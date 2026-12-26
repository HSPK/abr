import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { previewTarget, type PreviewTarget } from "../protocol/browser-preview.js";
import { HttpError } from "../shared/service.js";
import { authorized, sendWire } from "../shared/transport.js";
import type { WebAuth } from "./web-auth.js";
import { previewFailure, proxyPreview } from "./preview-proxy.js";
import { previewSurface } from "./preview-surface.js";
import type { PreviewSettings } from "./preview-settings.js";

interface Grant {
  target: PreviewTarget; daemon: WebSocket; session: string; consoleOrigin: string; ticket: string; cookie: string;
  expires: number; channels: Map<string, () => void>;
}
const secret = () => randomBytes(32).toString("hex");
const idle = 30 * 60_000;
const cookieName = "__Host-erga-preview";

export class BrowserPreviews {
  readonly capable = new WeakSet<WebSocket>();
  private readonly grants = new Map<string, Grant>();
  private readonly pending = new Map<string, (socket: WebSocket) => void>();
  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });
  private readonly sweep: NodeJS.Timeout;
  constructor(readonly config: PreviewSettings, private readonly auth: WebAuth,
    private readonly owner: (id: string) => WebSocket | undefined, private readonly token: string) {
    this.sweep = setInterval(() => {
      for (const [host, grant] of this.grants) if (!this.valid(grant)) this.remove(host);
    }, 5000);
    this.sweep.unref();
  }
  consoleRequest(request: IncomingMessage) {
    const host = request.headers.host?.toLowerCase();
    if (!this.config.origin) return !host?.startsWith("erga-preview-");
    return host === new URL(this.config.origin).host || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host ?? "");
  }
  async configure(request: IncomingMessage, input: unknown) {
    const previous = this.config.resolve(request.headers.host);
    await this.config.save(request.headers.origin, input);
    const current = this.config.resolve(request.headers.host);
    if (previous.domain !== current.domain || previous.automatic !== current.automatic) {
      for (const host of this.grants.keys()) this.remove(host);
    }
  }
  issue(request: IncomingMessage, sessionHash: string, input: unknown) {
    const consoleOrigin = request.headers.origin;
    if (!this.config.accepts(consoleOrigin)) throw new HttpError(403, "Open erga at its HTTPS console address.");
    const { domain } = this.config.resolve(request.headers.host);
    if (!domain) throw new HttpError(409, "Set the preview domain in Settings → General.");
    if (typeof input === "object" && input && "close" in input && typeof input.close === "string") {
      if (this.grants.get(input.close)?.session === sessionHash) this.remove(input.close);
      return { closed: true };
    }
    const parsed = previewTarget.safeParse(input);
    if (!parsed.success) throw new HttpError(400, "Invalid local address.");
    const daemon = this.owner(parsed.data.machineId);
    if (!daemon || daemon.readyState !== WebSocket.OPEN) throw new HttpError(409, "Machine is offline.");
    if (!this.capable.has(daemon)) throw new HttpError(409, "Update the daemon and enable its workspace over HTTPS or loopback.");
    if (this.grants.size >= 32) throw new HttpError(429, "Close another preview and try again.");
    const host = `erga-preview-${randomBytes(12).toString("hex")}.${domain}`;
    const ticket = secret();
    this.grants.set(host, { daemon, target: parsed.data, session: sessionHash, consoleOrigin, ticket, cookie: secret(),
      expires: Date.now() + 60000, channels: new Map() });
    return { host, ticket };
  }
  private valid(grant: Grant) {
    try {
      return grant.expires > Date.now() && grant.daemon === this.owner(grant.target.machineId)
        && grant.daemon.readyState === WebSocket.OPEN && this.auth.active(grant.session);
    } catch { return false; }
  }
  private remove(host: string) {
    const grant = this.grants.get(host);
    this.grants.delete(host);
    if (grant) for (const cancel of grant.channels.values()) cancel();
  }
  invalidate(owner: WebSocket | string) {
    for (const [host, grant] of this.grants) if (grant.daemon === owner || grant.session === owner) this.remove(host);
  }
  close() {
    clearInterval(this.sweep);
    for (const host of this.grants.keys()) this.remove(host);
    this.wss.close();
  }
  upgrade(request: IncomingMessage, output: Duplex, head: Buffer) {
    if (!this.consoleRequest(request)) {
      void this.handle(request, output, head).catch(() => output.destroy());
      return true;
    }
    if (request.url !== "/bridge/preview") return false;
    const channel = request.headers["erga-channel"];
    const connect = typeof channel === "string" && this.pending.get(channel);
    if (!connect || request.headers.origin || !authorized(request, this.token)) output.destroy();
    else this.wss.handleUpgrade(request, output, head, connect);
    return true;
  }
  async handle(request: IncomingMessage, output: ServerResponse | Duplex, head?: Buffer) {
    const host = request.headers.host?.toLowerCase() ?? "";
    const origin = `https://${host}`, grant = this.grants.get(host);
    const deny = () => previewFailure(output, 403, "Preview unavailable or expired. Reopen it in erga.");
    if (!grant || !this.valid(grant) || !request.url?.startsWith("/") || request.url.startsWith("//") ||
      request.url.includes("\\") || request.headers["service-worker"]) return deny();
    if ("writeHead" in output && grant.ticket) {
      if (request.method === "GET" && request.url === "/.erga/start") return previewSurface(output, grant.consoleOrigin);
      if (request.method !== "POST" || request.url !== "/.erga/authorize" || request.headers.origin !== origin) return deny();
      let ticket = "";
      for await (const chunk of request) {
        if (ticket.length + chunk.length > 64) return deny();
        ticket += chunk;
      }
      if (!grant.ticket || grant.ticket !== ticket || !this.valid(grant) || this.grants.get(host) !== grant) return deny();
      grant.ticket = "";
      grant.expires = Date.now() + idle;
      output.writeHead(204, { "cache-control": "no-store",
        "set-cookie": `${cookieName}=${grant.cookie}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned` });
      output.end();
      return;
    }
    if (grant.ticket || !request.headers.cookie?.split(/;\s*/).includes(`${cookieName}=${grant.cookie}`) ||
      (request.headers.origin !== undefined && request.headers.origin !== origin) ||
      (request.headers["sec-fetch-site"] && !["same-origin", "none"].includes(request.headers["sec-fetch-site"])) ||
      (head && (request.headers.upgrade?.toLowerCase() !== "websocket" || request.headers.origin !== origin)) ||
      !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(request.method ?? "")) return deny();
    grant.expires = Date.now() + idle;
    if ("writeHead" in output && request.url === "/.erga/check") {
      output.writeHead(204, { "cache-control": "no-store" }); output.end(); return;
    }
    if (grant.channels.size >= 24 || this.pending.size + this.wss.clients.size >= 48) {
      return previewFailure(output, 429, "Too many preview connections.");
    }
    const channel = randomUUID();
    const cancel = () => {
      clearTimeout(timer);
      this.pending.delete(channel);
      grant.channels.delete(channel);
      previewFailure(output, 502, "Machine connection unavailable.");
    };
    const timer = setTimeout(cancel, 10000);
    grant.channels.set(channel, cancel);
    output.on("error", () => output.destroy());
    output.once("close", () => { if (this.pending.has(channel)) cancel(); });
    this.pending.set(channel, wire => {
      clearTimeout(timer);
      this.pending.delete(channel);
      wire.on("error", () => wire.terminate());
      wire.once("close", () => grant.channels.delete(channel));
      if (!this.valid(grant) || output.destroyed || !grant.channels.has(channel)) { wire.terminate(); cancel(); return; }
      grant.channels.set(channel, () => wire.terminate());
      try { proxyPreview(wire, grant.target, origin, request, output, head); }
      catch { wire.terminate(); cancel(); }
    });
    if (!sendWire(grant.daemon, { type: "browser-preview", channel, ...grant.target })) cancel();
  }
}
