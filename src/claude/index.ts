import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { detailSnapshot, textRangeSnapshot, textSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { sessionKey, sessionSchema, type Session } from "../protocol.js";
import { livePreviewSchema } from "../protocol/navigation-protocol.js";
import type { PendingInteraction } from "../protocol/interaction-protocol.js";
import { commandResult } from "../sessions/commands.js";
import type { NativeAdapter, NativeHost } from "../sessions/native-adapter.js";
import { requirePrivate } from "../shared/config.js";
import { HttpError } from "../shared/service.js";
import { HistorySourceError } from "../history/history-source.js";
import { ClaudeHistory } from "./history.js";
import { ClaudeDelivery } from "./delivery.js";
import type { RuntimeStore } from "../storage/runtime-store.js";

const target = z.object({ id: z.string().uuid(), instance: z.string().uuid(), generation: z.string().uuid() });
const pollSchema = target.partial({ generation: true }).extend({
  cwd: z.string().max(4096).refine(isAbsolute), transcript: z.string().max(4096).refine(isAbsolute),
  revision: z.number().int().nonnegative(), turnId: z.string().min(1).max(128).optional(),
  model: sessionSchema.shape.model, response: sessionSchema.shape.lastResponse,
  context: z.object({ currentTokens: z.number().int().nonnegative(), tokenLimit: z.number().int().positive() }).optional(),
  status: z.enum(["idle", "busy", "waiting"]).optional(),
  preview: livePreviewSchema.pick({ id: true, offset: true, tool: true }).extend({ text: z.string().max(9216) }).optional(),
  active: z.array(z.string().uuid()).max(32).optional(),
}).strict();
const permissionSchema = target.extend({
  requestId: z.string().uuid(), serial: z.number().int().positive().optional(),
  tool: z.string().regex(/^[\w.-]{1,128}$/), input: z.string().max(16384),
}).strict();
const receiptSchema = target.extend({
  commandId: z.string().uuid(), status: z.enum(["accepted", "completed", "rejected", "delivery_unknown"]),
}).strict();
type Poll = z.infer<typeof pollSchema>;
type Permission = { request: PendingInteraction; answer(value?: object): void };
type Binding = {
  session: Session; info: Poll; lastSeen: number; history: ClaudeHistory;
  delivery: ClaudeDelivery; permissions: Map<string, Permission>; stamp: string;
};

async function body(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const part of request) {
    bytes += part.length;
    if (bytes > 96 * 1024) throw new HttpError(413, "Request too large");
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function send(response: ServerResponse, status: number, value?: object) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value ?? {}));
}

export async function startClaude(host: NativeHost, home: string, secrets: string[], canReadTools: () => Promise<boolean>,
  claims: Pick<RuntimeStore, "claimPermission">): Promise<NativeAdapter> {
  await requirePrivate(home, true);
  const socket = join(home, "claude.sock");
  if (!isAbsolute(socket) || Buffer.byteLength(socket) > 100) throw new Error("Use a shorter absolute ERGA_HOME for Claude");
  const projects = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  const bindings = new Map<string, Binding>();
  const offline = new Map<string, { generation: string; history: ClaudeHistory; stamp: string }>();
  const allowOffline = process.env.ERGA_CLAUDE_OFFLINE === "1";
  const key = (id: string) => sessionKey(host.machineId, "claude", id);
  let closed = false;
  let waiting = 0;

  function publish(b: Binding) {
    const { info, permissions } = b;
    const activity = permissions.size ? "waiting_permission" : info.status === "waiting" ? "waiting" :
      info.turnId || info.status === "busy" ? "running" : info.status === "idle" ? "idle" : "unknown";
    const now = new Date().toISOString();
    b.session = {
      ...b.session, connected: true, cwd: info.cwd, activity, updatedAt: now, model: info.model && textSnapshot(info.model, secrets, 512).text,
      usage: info.context ? { context: { ...info.context, reportedAt: now } } : undefined,
      lastResponse: info.response, pendingInteractions: permissions.size,
      capabilities: { ...b.session.capabilities, interrupt: Boolean(info.turnId) },
    };
    host.publish(b.session);
  }

  function detach(b: Binding) {
    bindings.delete(b.session.id);
    for (const p of b.permissions.values()) p.answer();
    b.delivery.close();
    const readable = allowOffline && Boolean(b.stamp) && b.stamp !== "missing";
    if (readable && !closed) offline.set(b.session.id, { generation: b.session.generation, history: b.history, stamp: b.stamp });
    host.publish({ ...b.session, connected: false, activity: "unknown", pendingInteractions: 0, updatedAt: new Date().toISOString(),
      capabilities: { read: readable, interrupt: false, prompt: false, terminal: false } });
  }

  function poll(info: Poll, response: ServerResponse) {
    const id = key(info.id);
    const parts = relative(projects, info.transcript).split("/");
    if (parts.length !== 2 || !parts[0] || parts[0] === ".." || parts[1] !== `${info.id}.jsonl` ||
        resolve(info.transcript) !== info.transcript) return send(response, 403);
    let b = bindings.get(id);
    if (b && Date.now() - b.lastSeen > 5000) { detach(b); b = undefined; }
    if (info.generation && (!b || b.info.instance !== info.instance || b.session.generation !== info.generation)) return send(response, 410);
    if (b && (b.info.instance !== info.instance || b.info.transcript !== info.transcript)) return send(response, 409);
    if (!b) {
      const session: Session = {
        id, machineId: host.machineId, nativeSessionId: info.id, adapter: "claude", generation: randomUUID(),
        cwd: info.cwd, title: `Claude Code · ${info.id.slice(0, 8)}`, connected: true, activity: "unknown",
        updatedAt: new Date().toISOString(),
        capabilities: { read: true, prompt: true, interrupt: false, interactions: true, terminal: false,
          input: { modes: ["immediate", "enqueue"], defaultMode: "immediate", slashCommands: [] } },
      };
      b = { info, session, history: new ClaudeHistory(info.transcript, secrets, canReadTools), stamp: "", lastSeen: Date.now(),
        delivery: new ClaudeDelivery(), permissions: new Map() };
      publish(b);
      offline.delete(id);
      bindings.set(id, b);
    }
    const prev = b.info;
    b.info = info;
    b.lastSeen = Date.now();
    if (prev.turnId !== info.turnId || prev.status !== info.status || prev.model !== info.model ||
        prev.context?.currentTokens !== info.context?.currentTokens || prev.context?.tokenLimit !== info.context?.tokenLimit ||
        prev.cwd !== info.cwd || prev.response?.id !== info.response?.id || prev.response?.completed !== info.response?.completed) publish(b);
    const generation = b.session.generation;
    // Transcript writes can land after turn.complete, including tool completions.
    void stat(info.transcript).then(file => ClaudeHistory.stamp(file), () => "missing").then(stamp => {
      if (bindings.get(id) !== b || b.info !== info || stamp === b.stamp) return;
      b.stamp = stamp;
      host.changed(id, generation);
    });
    if (prev.revision !== info.revision || prev.preview?.id !== info.preview?.id) host.changed(id, generation);
    const command = info.generation ? b.delivery.take(info.turnId, info.active) : undefined;
    send(response, 200, { generation, command });
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.method !== "POST" || request.headers["content-type"] !== "application/json") return send(response, 400);
    const raw = await body(request);
    if (closed) return send(response, 410);
    if (request.url === "/poll") return poll(pollSchema.parse(raw), response);
    const value = target.parse(raw);
    const b = bindings.get(key(value.id));
    if (!b || b.info.instance !== value.instance || b.session.generation !== value.generation) return send(response, 410);
    if (request.url === "/detach") {
      detach(b);
      return send(response, 200);
    }
    if (request.url === "/receipt") {
      const { commandId, status } = receiptSchema.parse(raw);
      if (!b.delivery.receipt(commandId, status)) return send(response, 409);
      return send(response, 200);
    }
    if (request.url !== "/permission") return send(response, 404);
    const { requestId, serial, tool, input } = permissionSchema.parse(raw);
    if (b.permissions.has(requestId)) return send(response, 409);
    // Reserve socket capacity for heartbeats and receipts. A 429 means not admitted.
    if (waiting >= 96) return send(response, 429);
    const detail = detailSnapshot(JSON.parse(input), secrets, { limit: 32768 });
    if (detail.truncated || detail.redacted) return send(response, 409);
    waiting++;
    let claimed: boolean;
    try { claimed = await claims.claimPermission(b.session.id, value.instance, requestId, serial); }
    catch { waiting--; return send(response, 503); }
    if (closed || response.destroyed || bindings.get(b.session.id) !== b || Date.now() - b.lastSeen > 5000) {
      waiting--;
      if (!response.destroyed) send(response, 410);
      return;
    }
    if (!claimed) { waiting--; return send(response, 409); }
    const fingerprint = createHash("sha256").update(JSON.stringify([value.generation, requestId, tool, input, randomUUID()])).digest("hex");
    const expires = Date.now() + 60000;
    const timer = setTimeout(() => answer(), 60000);
    const answer = (result?: object) => {
      clearTimeout(timer);
      if (b.permissions.get(requestId)?.answer !== answer) return;
      b.permissions.delete(requestId);
      waiting--;
      if (!response.destroyed) {
        if (result && Date.now() < expires) send(response, 200, result);
        else send(response, 409);
      }
      if (bindings.get(b.session.id) === b) publish(b);
    };
    b.permissions.set(requestId, { answer, request: { kind: "permission", requestId, fingerprint,
      title: "Claude Code permission", message: tool, details: detail.text, canRespond: true } });
    response.once("close", () => answer());
    publish(b);
  }

  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, (request, response) => {
    void handle(request, response).catch(error => {
      if (!response.headersSent) send(response, error instanceof HttpError ? error.status : 400);
    });
  });
  server.maxConnections = 128;
  server.keepAliveTimeout = 1000;
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(socket, () => { server.off("error", fail); ok(); });
  });
  try { await chmod(socket, 0o600); } catch (error) { server.close(); throw error; }
  const sweep = setInterval(() => {
    for (const b of bindings.values()) if (Date.now() - b.lastSeen > 5000) detach(b);
  }, 1000);
  return {
    async read(session, query) {
      const b = bindings.get(session.id);
      const saved = offline.get(session.id);
      if (!b && !session.connected && saved?.generation === session.generation) {
        const reply = await saved.history.read(session, query, saved.stamp);
        if (offline.get(session.id) !== saved) throw new HistorySourceError("Claude reconnected", 409, "history_changed");
        return reply;
      }
      if (!b || b.session.generation !== session.generation) throw new HistorySourceError("Claude Mod is offline", 409);
      const reply = await b.history.read(session, query);
      const { preview, revision, turnId } = b.info;
      if (preview && turnId && "users" in reply.data && !reply.data.events.hasMore) {
        let start = Math.max(0, preview.text.length - 8192);
        if (/[\uDC00-\uDFFF]/.test(preview.text.charAt(start))) start++;
        const clean = textRangeSnapshot(preview.text, start, preview.text.length, secrets);
        reply.data.preview = {
          id: preview.id, revision, generation: session.generation, timestamp: b.session.updatedAt,
          text: clean.text.slice(-8192), offset: (preview.offset ?? 0) + start,
          ...(preview.tool ? { tool: textSnapshot(preview.tool, secrets, 128).text } : {}),
        };
      }
      return reply;
    },
    async interactions(session) {
      const b = bindings.get(session.id);
      if (!b || b.session.generation !== session.generation) throw new HttpError(409, "Claude binding changed");
      const requests: PendingInteraction[] = [];
      let bytes = 0;
      for (const { request } of b.permissions.values()) {
        bytes += Buffer.byteLength(JSON.stringify(request));
        if (requests.length >= 16 || bytes > 120 * 1024) break;
        requests.push(request);
      }
      return { requests, incomplete: requests.length < b.permissions.size };
    },
    stopTurn(sessionId) { return bindings.get(sessionId)?.info.turnId; },
    async dispatch(command, deadline) {
      const b = bindings.get(command.sessionId);
      if (!b || b.session.generation !== command.generation || Date.now() - b.lastSeen > 5000) {
        return commandResult(command, "rejected", "Claude binding unavailable");
      }
      const permission = command.kind === "respond" ? b.permissions.get(command.requestId) : undefined;
      if (command.kind === "respond" && (!permission || permission.request.fingerprint !== command.requestFingerprint ||
          !["allow_once", "deny"].includes(command.response.action))) return commandResult(command, "rejected", "Permission is stale or unsupported");
      if (command.kind !== "respond" && command.kind !== "prompt" && !(command.kind === "interrupt" && b.info.turnId)) {
        return commandResult(command, "rejected", "Unsupported Claude operation");
      }
      return b.delivery.submit(command, b.info.turnId, command.kind === "respond" ? () => permission!.answer({
        generation: command.generation, requestId: command.requestId, commandId: command.id, action: command.response.action,
      }) : undefined, deadline);
    },
    async close() {
      closed = true;
      offline.clear();
      clearInterval(sweep);
      for (const b of bindings.values()) detach(b);
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    },
  };
}
