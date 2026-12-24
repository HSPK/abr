import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import * as webpush from "web-push";
import { z } from "zod";
import type { Session } from "../protocol.js";
import { completedResponse, notificationPreferences, type AgentNotification, type NotificationTarget } from "../protocol/notifications.js";
import type { HistoryRead } from "../history/history-source.js";
import { sessionPreview } from "./notification-preview.js";
import { requirePrivate } from "../shared/config.js";
import { shortId } from "../shared/short-id.js";
import { HttpError } from "../shared/service.js";
import type { StoreAccess } from "../storage/store-protocol.js";
import type { WebAuth } from "./web-auth.js";

const subscription = z.object({
  endpoint: z.string().max(4096).refine(value => {
    const url = URL.parse(value);
    return url?.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash &&
      ["web.push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com"].includes(url.hostname);
  }),
  keys: z.object({ auth: z.string().regex(/^[\w-]{22}$/), p256dh: z.string().regex(/^[\w-]{87}$/) }),
});
const registration = z.object({ subscription, preferences: notificationPreferences }).strict();
const device = registration.extend({ owner: z.string().regex(/^[a-f0-9]{64}$/) });
const config = z.object({
  keys: z.object({ publicKey: z.string().regex(/^[\w-]{87}$/), privateKey: z.string().regex(/^[\w-]{43}$/) }),
  devices: z.array(device).max(32),
});
type Device = z.infer<typeof device>;
type Notice = { target: NotificationTarget | AgentNotification; owner: string; expires: number };
const ttl = 300;
const maxBytes = 2 * 1024 * 1024;

function enabled(device: Device, target: Notice["target"]) {
  const mode = device.preferences.overrides.find(([key]) => key === target.sessionId)?.[1] ?? device.preferences.enabled;
  return mode === ("body" in target ? "agent" : true);
}

export type PushSender = (subscription: webpush.PushSubscription, payload: string, options: webpush.RequestOptions) => Promise<unknown>;

export class SessionPush {
  private readonly path: string;
  private state?: z.infer<typeof config>;
  private writing = Promise.resolve();
  private pending = 0;
  private sending = 0;
  private readonly notices = new Map<string, Notice>();
  private readonly previous = new Map<string, Pick<Session, "generation" | "connected" | "lastResponse">>();

  constructor(private readonly home: string, private readonly store: StoreAccess, private readonly auth: WebAuth,
    private readonly read: HistoryRead, private readonly send: PushSender = webpush.sendNotification) {
    this.path = join(home, "web-push.json");
  }

  async restore() {
    try {
      await requirePrivate(this.path, false);
      const file = await open(this.path, "r");
      try {
        if ((await file.stat()).size > maxBytes) throw new Error();
        this.state = config.parse(JSON.parse(await file.readFile("utf8")));
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.unavailable = true;
        console.error("[erga-server] Cannot read private Web Push configuration");
      }
    }
  }

  private unavailable = false;
  private async update(change: (devices: Device[]) => Device[]) {
    if (this.unavailable || this.pending >= 32) throw new HttpError(503, "Web Push is unavailable.");
    this.pending++;
    const write = this.writing.then(async () => {
      const devices = change((this.state?.devices ?? []).filter(row => this.auth.active(row.owner)));
      const next = { keys: this.state?.keys ?? webpush.generateVAPIDKeys(), devices };
      const content = JSON.stringify(next);
      if (devices.length > 32 || Buffer.byteLength(content) > maxBytes) throw new HttpError(409, "Too many push subscriptions.");
      await requirePrivate(this.home, true);
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        const file = await open(temp, "wx", 0o600);
        try { await file.writeFile(content); await file.sync(); } finally { await file.close(); }
        await rename(temp, this.path);
        this.state = next;
      } finally { await unlink(temp).catch(() => {}); }
    });
    this.writing = write.catch(() => {});
    try { await write; } finally { this.pending--; }
  }

  async publicKey() {
    if (!this.state) await this.update(rows => rows);
    return this.state!.keys.publicKey;
  }

  async register(owner: string, input: unknown) {
    const parsed = registration.safeParse(input);
    if (!parsed.success || !this.state) throw new HttpError(400, "Invalid Web Push subscription.");
    const target = { ...parsed.data, owner };
    await this.update(rows => {
      if (!this.auth.active(owner)) throw new HttpError(401, "Sign in again.");
      return [...rows.filter(row => row.owner !== owner && row.subscription.endpoint !== target.subscription.endpoint), target];
    });
  }

  async remove(owner: string, expected?: Device) {
    if (this.state?.devices.some(row => row.owner === owner)) {
      await this.update(rows => rows.filter(row => expected ? row !== expected : row.owner !== owner));
    }
  }

  committed(session: Readonly<Session>) {
    const { id, generation, connected, lastResponse } = session;
    const response = completedResponse(this.previous.get(id), session);
    if (connected) this.previous.set(id, { generation, connected, lastResponse });
    else this.previous.delete(id);
    if (!response || !this.state?.devices.length) return;
    this.dispatch({ sessionId: id, generation, responseId: response });
  }

  async agent(input: AgentNotification) {
    const session = this.store.getSession(input.sessionId);
    if (!session?.connected || session.generation !== input.generation) throw new HttpError(409, "Session changed or offline.");
    const preview = await sessionPreview(this.store, this.read, input);
    const current = this.store.getSession(input.sessionId);
    if (!preview || !current?.connected || current.generation !== input.generation) throw new HttpError(409, "Session changed or offline.");
    const clean = (text: string) => JSON.parse(this.auth.redactJson(JSON.stringify(text))) as string;
    const entry = { ...input, title: clean(preview.title), body: clean(input.body),
      sessionTitle: clean(this.store.sessionName(current.id) || current.title), createdAt: new Date().toISOString() };
    const created = await this.store.addInbox(entry);
    return { id: input.id, recorded: true, queued: created ? this.dispatch(entry) : 0 };
  }

  private dispatch(target: Notice["target"]) {
    if (!this.state) return 0;
    const token = shortId(target.sessionId);
    const identifier = "body" in target ? target.id : target.responseId;
    let queued = 0;
    for (const device of this.state.devices) {
      if (!enabled(device, target) || !this.auth.active(device.owner) || this.sending >= 64) continue;
      const key = randomUUID();
      if (this.notices.size >= 1024) this.notices.delete(this.notices.keys().next().value!);
      this.notices.set(key, { owner: device.owner, target, expires: Date.now() + ttl * 1000 });
      setTimeout(() => this.notices.delete(key), ttl * 1000).unref();
      queued++;
      this.sending++;
      void this.deliver(device, JSON.stringify({ key, token, tag: `erga:${token}:${shortId(identifier)}` }))
        .finally(() => { this.sending--; });
    }
    return queued;
  }

  private async deliver(target: Device, payload: string) {
    try {
      await this.send(target.subscription, payload, {
        TTL: ttl, timeout: 10000, urgency: "high",
        vapidDetails: { subject: "https://hspk.github.io/erga/", ...this.state!.keys },
      });
    } catch (error) {
      const status = (error as { statusCode?: number })?.statusCode;
      if (status === 404 || status === 410) await this.remove(target.owner, target).catch(() => {});
      else console.warn("[erga-server] Web Push delivery failed", typeof status === "number" ? status : "unavailable");
    }
  }

  async details(owner: string, key: string) {
    const notice = this.notices.get(key);
    if (!notice || notice.owner !== owner || notice.expires < Date.now()) return;
    const preview = await this.preview(owner, notice.target);
    if (this.state?.devices.some(row => row.owner === owner && enabled(row, notice.target))) return preview;
  }

  async preview(owner: string, target: Notice["target"]) {
    const preview = await sessionPreview(this.store, this.read, target);
    if (this.auth.active(owner)) return preview;
  }
}
