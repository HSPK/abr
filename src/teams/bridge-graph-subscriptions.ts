import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import { closeServer, HttpError, listen } from "../shared/service.js";
import type { BridgeGraphConfig, BridgeRoute } from "./bridge-config.js";

export type GraphRequest = (path: string, method?: "GET" | "POST" | "PATCH" | "DELETE", body?: object,
  signal?: AbortSignal) => Promise<unknown>;

const groupSchema = z.object({ id: z.string(), chatType: z.literal("group"), tenantId: z.string().toLowerCase() });
export async function verifiedGroup(request: GraphRequest, route: BridgeRoute, signal: AbortSignal) {
  const path = `/chats/${encodeURIComponent(route.chatId)}`;
  const chat = groupSchema.safeParse(await request(path, "GET", undefined, signal)).data;
  if (!chat || chat.id !== route.chatId || chat.tenantId !== route.tenant) {
    throw new HttpError(403, "Microsoft Graph chat does not match the configured group and tenant.");
  }
  return path;
}

const noticeSchema = z.object({
  subscriptionId: z.string(), tenantId: z.string().toLowerCase(), changeType: z.literal("created"),
  clientState: z.string().regex(/^[0-9a-f]{64}$/), resource: z.string(),
  resourceData: z.object({ id: z.string().optional() }).nullish(),
});
const batchSchema = z.object({ value: z.array(noticeSchema).min(1).max(64) });
const subscriptionSchema = z.object({ id: z.string().regex(/^[\w-]{1,128}$/), expirationDateTime: z.string().datetime({ offset: true }) });
interface Subscription {
  route: BridgeRoute;
  secret: string;
  id?: string;
  expires: number;
  timer?: NodeJS.Timeout;
}

function authenticatedId(subscription: Subscription, notice: z.infer<typeof noticeSchema>) {
  const { route, secret, expires } = subscription;
  if (expires <= Date.now() || route.tenant !== notice.tenantId ||
      !timingSafeEqual(Buffer.from(secret), Buffer.from(notice.clientState))) return;
  // Basic notifications require resource, not resourceData. Never fetch a callback-supplied URL.
  let resource: string;
  try { resource = decodeURIComponent(notice.resource).replace(/^\//, ""); }
  catch { return; }
  const match = /^chats\('([^']+)'\)\/messages\('([\w-]{1,512})'\)$/.exec(resource) ??
    /^chats\/([^/]+)\/messages\/([\w-]{1,512})$/.exec(resource);
  if (match?.[1] !== route.chatId || (notice.resourceData?.id !== undefined && notice.resourceData.id !== match[2])) return;
  return match[2];
}

async function readBatch(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 128 * 1024) return;
    chunks.push(chunk);
  }
  try { return batchSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8"))).data; }
  catch { return; }
}

export function graphSubscriptions(config: BridgeGraphConfig, drafts: BridgeRoute[], request: GraphRequest,
    enqueue: (routeId: string, messageId: string) => Promise<void>) {
  const callback = config.notificationUrl && drafts.length ? new URL(config.notificationUrl) : undefined;
  const subscriptions: Subscription[] = drafts.map(route => ({ route, secret: randomBytes(32).toString("hex"), expires: 0 }));
  const stopped = new AbortController();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "POST" || url.pathname !== callback?.pathname || stopped.signal.aborted) {
      return res.writeHead(404).end();
    }
    const token = url.searchParams.get("validationToken");
    if (token && token.length <= 4096) {
      return res.writeHead(200, { "content-type": "text/plain", "x-content-type-options": "nosniff", "cache-control": "no-store" }).end(token);
    }
    const batch = await readBatch(req);
    if (!batch) return res.writeHead(400).end();
    const work = [];
    for (const notice of batch.value) {
      const sub = subscriptions.find(item => item.id === notice.subscriptionId);
      const id = sub && authenticatedId(sub, notice);
      if (!sub || !id) return res.writeHead(403).end();
      work.push({ routeId: sub.route.id, id });
    }
    // Graph can redeliver unacknowledged batches. Only acknowledge after the bridge accepts them.
    for (const { routeId, id } of work) {
      stopped.signal.throwIfAborted();
      await enqueue(routeId, id);
    }
    res.writeHead(202).end();
  }

  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000 }, (req, res) => {
    void handle(req, res).catch(() => res.writeHead(503).end());
  });
  server.maxConnections = 16;
  server.setTimeout(15000);

  function schedule(sub: Subscription, delay: number) {
    if (stopped.signal.aborted) return;
    sub.timer = setTimeout(() => {
      void renew(sub).catch(error => {
        if (error?.status === 404) sub.expires = 0;
        schedule(sub, 60000);
      });
    }, delay);
    sub.timer.unref();
  }

  async function renew(sub: Subscription, signal = stopped.signal) {
    await verifiedGroup(request, sub.route, signal);
    // Stay below Graph's one-hour threshold for requiring a separate lifecycle endpoint.
    const expirationDateTime = new Date(Date.now() + 50 * 60000).toISOString();
    const existing = sub.id && sub.expires > Date.now() ? sub.id : undefined;
    const result = existing
      ? await request(`/subscriptions/${existing}`, "PATCH", { expirationDateTime }, signal)
      : await request("/subscriptions", "POST", {
          notificationUrl: config.notificationUrl, clientState: sub.secret, changeType: "created", includeResourceData: false,
          resource: `/chats/${sub.route.chatId}/messages?$filter=mentions/any(u: u/mentioned/user/id eq '${config.ownerOid}')`,
          expirationDateTime,
        }, signal);
    const value = subscriptionSchema.safeParse(result).data;
    if (!value || (existing && existing !== value.id) || Date.parse(value.expirationDateTime) <= Date.now()) {
      throw new Error("Invalid Microsoft Graph subscription response.");
    }
    sub.id = value.id;
    sub.expires = Date.parse(value.expirationDateTime);
    schedule(sub, Math.max(1000, sub.expires - Date.now() - 10 * 60000));
  }

  async function close() {
    if (stopped.signal.aborted) return;
    stopped.abort();
    for (const sub of subscriptions) clearTimeout(sub.timer);
    if (server.listening) {
      const closed = closeServer(server);
      server.closeAllConnections();
      await closed;
    }
    await Promise.allSettled(subscriptions.filter(sub => sub.id).map(sub => request(`/subscriptions/${sub.id}`, "DELETE")));
  }

  async function start() {
    stopped.signal.throwIfAborted();
    if (!callback || server.listening) return;
    if (callback.protocol !== "https:") throw new Error("Microsoft Graph notifications require HTTPS.");
    await listen(server, "127.0.0.1", config.port);
    try {
      const startup = AbortSignal.any([stopped.signal, AbortSignal.timeout(30000)]);
      const pending = subscriptions.values();
      await Promise.all(Array.from({ length: Math.min(subscriptions.length, 4) }, async () => {
        for (const sub of pending) {
          startup.throwIfAborted();
          await renew(sub, startup);
        }
      }));
    } catch (error) {
      await close();
      throw error;
    }
  }
  return { start, close, subscribed: (id: string) => !stopped.signal.aborted &&
    subscriptions.some(sub => sub.route.id === id && sub.expires > Date.now()) };
}
