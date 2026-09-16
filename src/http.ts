import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { commandSchema, errorMessage, type Command, type CommandResult, type TerminalContent, type ToolDetails } from "./protocol.js";
import { authorized } from "./transport.js";
import type { BridgeStore } from "./store.js";
import { WebAuth, WebAuthError } from "./web-auth.js";
import { AvatarError, GitHubAvatars, sessionAvatarLogin } from "./avatar.js";
import { HistorySourceError, type HistoryQuery, type HistoryRead } from "./history-source.js";
import { historyBinding, historySession, validateHistoryReply } from "./history-rpc.js";

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function json(response: ServerResponse, status: number, value: unknown, redact?: (serialized: string) => string): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  const serialized = JSON.stringify(value);
  response.end(redact ? redact(serialized) : serialized);
}

async function body(request: IncomingMessage): Promise<unknown> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 256 * 1024) throw new HttpError(413, "Request is too large");
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new HttpError(400, "Invalid JSON body"); }
}

export interface HttpOptions {
  token: string;
  store: BridgeStore;
  submit: (command: Command) => Promise<CommandResult>;
  historyRead?: HistoryRead;
  terminal?: (sessionId: string, generation: string) => Promise<TerminalContent>;
  web?: boolean;
  name: string;
}
export interface ToolDetailsResponse {
  tool: ToolDetails | null;
  status: "found" | "missing" | "unavailable";
  error?: string;
}

export function createHttpService(options: HttpOptions): Server {
  const avatars = new GitHubAvatars();
  let avatarCallers = 0;
  const webAuth = options.web ? new WebAuth(options.token, options.store) : undefined;
  const redact = webAuth ? (serialized: string) => webAuth.redactJson(serialized) : undefined;
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.headersSent) { response.destroy(); return; }
      if (error instanceof HistorySourceError) json(response, error.httpStatus, { error: error.message, code: error.code }, redact);
      else if (error instanceof HttpError || error instanceof WebAuthError || error instanceof AvatarError) json(response, error.status, { error: error.message }, redact);
      else {
        console.error(`[${options.name}] request failed: ${errorMessage(error)}`);
        json(response, 500, { error: "Internal bridge error; consult the service log" }, redact);
      }
    });
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 64;

  async function readHistory(id: string, query: HistoryQuery, url: URL): Promise<object> {
    const historyEpoch = optionalBounded(url.searchParams.get("historyEpoch"), 256, "historyEpoch");
    const generation = optionalBounded(url.searchParams.get("generation"), 128, "generation");
    if (generation !== undefined && !("options" in query)) {
      throw new HistorySourceError("This native detail endpoint requires historyEpoch, not a generation filter", 409, "history_changed");
    }
    const session = historySession(options.store.getSession(id));
    if (!options.historyRead) throw new HistorySourceError("Native history source is unavailable", 409);
    const input = { ...query, ...(historyEpoch === undefined ? {} : { historyEpoch }) };
    const reply = validateHistoryReply(session, input, await options.historyRead(session, input));
    const current = options.store.getSession(id);
    if (!current || historyBinding(current) !== historyBinding(session)) {
      throw new HistorySourceError("History binding changed; select the session again", 409, "history_changed");
    }
    return { ...reply.data, historyEpoch: reply.historyEpoch };
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/health") {
      json(response, 200, { status: "ok", service: options.name, version: "0.1.0" }, redact);
      return;
    }
    const assets: Record<string, { file: string; type: string }> = {
      "/": { file: "../web/index.html", type: "text/html; charset=utf-8" },
      "/app.js": { file: "../web/app.js", type: "text/javascript; charset=utf-8" },
      "/connection.js": { file: "../web/connection.js", type: "text/javascript; charset=utf-8" },
      "/workspace.js": { file: "../web/workspace.js", type: "text/javascript; charset=utf-8" },
      "/composer-layout.js": { file: "../web/composer-layout.js", type: "text/javascript; charset=utf-8" },
      "/lifecycle.js": { file: "../web/lifecycle.js", type: "text/javascript; charset=utf-8" },
      "/input.js": { file: "../web/input.js", type: "text/javascript; charset=utf-8" },
      "/command-id.js": { file: "../web/command-id.js", type: "text/javascript; charset=utf-8" },
      "/model.js": { file: "../web/model.js", type: "text/javascript; charset=utf-8" },
      "/render.js": { file: "../web/render.js", type: "text/javascript; charset=utf-8" },
      "/timeline.js": { file: "../web/timeline.js", type: "text/javascript; charset=utf-8" },
      "/terminal.js": { file: "../web/terminal.js", type: "text/javascript; charset=utf-8" },
      "/timeline-state.js": { file: "../web/timeline-state.js", type: "text/javascript; charset=utf-8" },
      "/timeline-view.js": { file: "../web/timeline-view.js", type: "text/javascript; charset=utf-8" },
      "/extensions/copilot/message-content.mjs": { file: "../extensions/copilot/message-content.mjs", type: "text/javascript; charset=utf-8" },
      "/extensions/copilot/input.mjs": { file: "../extensions/copilot/input.mjs", type: "text/javascript; charset=utf-8" },
      "/style.css": { file: "../web/style.css", type: "text/css; charset=utf-8" },
      "/assets/copilot.svg": { file: "../web/assets/copilot.svg", type: "image/svg+xml" },
      "/vendor/marked.js": { file: "../node_modules/marked/lib/marked.esm.js", type: "text/javascript; charset=utf-8" },
      "/vendor/purify.js": { file: "../node_modules/dompurify/dist/purify.es.mjs", type: "text/javascript; charset=utf-8" },
      "/fonts/plex-sans-400.woff2": { file: "../node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-400-normal.woff2", type: "font/woff2" },
      "/fonts/plex-sans-500.woff2": { file: "../node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-500-normal.woff2", type: "font/woff2" },
      "/fonts/plex-sans-600.woff2": { file: "../node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-600-normal.woff2", type: "font/woff2" },
      "/fonts/plex-mono-400.woff2": { file: "../node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2", type: "font/woff2" },
      "/fonts/plex-mono-500.woff2": { file: "../node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2", type: "font/woff2" },
    };
    const asset = assets[url.pathname];
    if (options.web && request.method === "GET" && asset) {
      const content = await readFile(new URL(asset.file, import.meta.url));
      response.writeHead(200, {
        "content-type": asset.type,
        "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      });
      response.end(content);
      return;
    }
    if (webAuth && url.pathname === "/api/auth/login" && request.method === "POST") {
      webAuth.sameOrigin(request, false);
      if (!authorized(request, options.token)) throw new HttpError(401, "Invalid or missing bearer token");
      const session = webAuth.createSession(request);
      response.setHeader("set-cookie", session.cookie);
      json(response, 200, { authenticated: true, expiresAt: session.expiresAt }, redact);
      return;
    }
    if (webAuth && url.pathname === "/api/auth/session" && request.method === "GET") {
      const session = webAuth.authenticate(request, { requireOrigin: false });
      json(response, 200, { authenticated: true, expiresAt: session.expiresAt }, redact);
      return;
    }
    if (webAuth && url.pathname === "/api/auth/logout" && request.method === "POST") {
      const clear = webAuth.clearCookie(request);
      webAuth.revoke(request);
      response.setHeader("set-cookie", clear);
      json(response, 200, { authenticated: false }, redact);
      return;
    }
    const unsafe = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
    if (!authorized(request, options.token)) {
      if (!webAuth) throw new HttpError(401, "Invalid or missing bearer token");
      webAuth.authenticate(request, { requireOrigin: unsafe });
    }
    if (request.method === "GET" && url.pathname === "/api/sessions") {
      json(response, 200, { sessions: options.store.sessions(), machines: options.store.machines() }, redact);
      return;
    }
    const avatar = /^\/api\/sessions\/([^/]+)\/avatar$/.exec(url.pathname);
    if (request.method === "GET" && avatar?.[1]) {
      webAuth?.sameOrigin(request, false);
      const id = decodeSegment(avatar[1], "session identifier");
      if (id.length > 512 || url.searchParams.getAll("login").length !== 1 ||
          [...url.searchParams.keys()].some((key) => key !== "login")) throw new HttpError(400, "An exact recorded avatar login is required");
      const login = sessionAvatarLogin(options.store.getSession(id), url.searchParams.get("login"));
      if (avatarCallers >= 128) throw new HttpError(429, "Too many avatar requests");
      avatarCallers++;
      try {
        const image = await avatars.get(login);
        sessionAvatarLogin(options.store.getSession(id), login);
        response.writeHead(200, {
          "content-type": image.type, "content-length": image.body.length,
          "cache-control": "private, no-store", "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox", "cross-origin-resource-policy": "same-origin",
        });
        response.end(image.body);
      } finally { avatarCallers--; }
      return;
    }
    const terminal = /^\/api\/sessions\/([^/]+)\/terminal$/.exec(url.pathname);
    if (request.method === "GET" && terminal?.[1]) {
      const id = decodeSegment(terminal[1], "session identifier");
      const generation = optionalBounded(url.searchParams.get("generation"), 128, "generation");
      if (generation === undefined || url.searchParams.getAll("generation").length !== 1) {
        throw new HttpError(400, "An exact session generation is required");
      }
      if (!options.terminal) throw new HttpError(409, "Terminal reading is unavailable");
      json(response, 200, await options.terminal(id, generation), redact);
      return;
    }
    const eventDetail = /^\/api\/sessions\/([^/]+)\/events\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && eventDetail?.[1] && eventDetail[2]) {
      const id = decodeSegment(eventDetail[1], "session identifier");
      const eventId = decodeSegment(eventDetail[2], "event identifier");
      if (!options.store.getSession(id)) throw new HttpError(404, "Session not found");
      if (eventId.length === 0 || eventId.length > 128) throw new HttpError(400, "Invalid event identifier");
      json(response, 200, await readHistory(id, { operation: "event", eventId }, url), redact);
      return;
    }
    const toolDetail = /^\/api\/sessions\/([^/]+)\/tool-calls\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && toolDetail?.[1] && toolDetail[2]) {
      const id = decodeSegment(toolDetail[1], "session identifier");
      const toolCallId = decodeSegment(toolDetail[2], "tool call identifier");
      if (!options.store.getSession(id)) throw new HttpError(404, "Session not found");
      const generation = optionalBounded(url.searchParams.get("generation"), 128, "generation");
      const agentId = optionalBounded(url.searchParams.get("agentId"), 256, "agentId");
      if (toolCallId.length === 0 || toolCallId.length > 256) throw new HttpError(400, "Invalid tool call identifier");
      if (generation !== undefined) throw new HistorySourceError("Native tool details require historyEpoch, not a generation filter", 409, "history_changed");
      json(response, 200, await readHistory(id, {
        operation: "tool-details", toolCallId, ...(agentId === undefined ? {} : { agentId }),
      }, url), redact);
      return;
    }
    const search = /^\/api\/sessions\/([^/]+)\/search$/.exec(url.pathname);
    if (request.method === "GET" && search?.[1]) {
      const id = decodeSegment(search[1], "session identifier");
      if (!options.store.getSession(id)) throw new HttpError(404, "Session not found");
      const q = url.searchParams.get("q");
      const hasAfter = url.searchParams.has("after");
      const after = parseSequence(url.searchParams.get("after") ?? "0", "after", 0);
      const before = url.searchParams.has("before") ? parseSequence(url.searchParams.get("before"), "before", 1) : undefined;
      const snapshot = url.searchParams.has("snapshot") ? parseSequence(url.searchParams.get("snapshot"), "snapshot", 0) : undefined;
      const tailValue = url.searchParams.get("tail");
      const explicitTail = tailValue === "true";
      const tail = tailValue === null ? !hasAfter && before === undefined : explicitTail;
      const limit = parseLimit(url.searchParams.get("limit") ?? "100", 100);
      const generation = optionalBounded(url.searchParams.get("generation"), 128, "generation");
      if (q === null || q.trim().length === 0 || q.length > 256 ||
          (tailValue !== null && tailValue !== "true" && tailValue !== "false") ||
          Number(hasAfter) + Number(before !== undefined) + Number(explicitTail) > 1) {
        throw new HttpError(400, "Invalid search");
      }
      json(response, 200, await readHistory(id, { operation: "search", options: {
        q, after, tail, limit,
        ...(before === undefined ? {} : { before }),
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(generation === undefined ? {} : { generation }),
      } }, url), redact);
      return;
    }
    const sync = /^\/api\/sessions\/([^/]+)\/sync$/.exec(url.pathname);
    if (request.method === "GET" && sync?.[1]) {
      const id = decodeSegment(sync[1], "session identifier");
      if (!options.store.getSession(id)) throw new HttpError(404, "Session not found");
      const after = parseSequence(url.searchParams.get("after") ?? "0", "after", 0);
      const usersAfter = parseSequence(url.searchParams.get("usersAfter") ?? "0", "usersAfter", 0);
      const searchAfter = url.searchParams.has("searchAfter") ? parseSequence(url.searchParams.get("searchAfter"), "searchAfter", 0) : undefined;
      const limit = parseLimit(url.searchParams.get("limit") ?? "200", 500);
      const generation = optionalBounded(url.searchParams.get("generation"), 128, "generation");
      const q = url.searchParams.get("q") ?? undefined;
      if (q !== undefined && (q.trim().length === 0 || q.length > 256)) throw new HttpError(400, "Invalid search");
      json(response, 200, await readHistory(id, { operation: "sync", options: {
        after, usersAfter, limit,
        ...(searchAfter === undefined ? {} : { searchAfter }),
        ...(generation === undefined ? {} : { generation }),
        ...(q === undefined ? {} : { q }),
      } }, url), redact);
      return;
    }
    const history = /^\/api\/sessions\/([^/]+)\/(events|user-messages)$/.exec(url.pathname);
    if (request.method === "GET" && history?.[1]) {
      const id = decodeSegment(history[1], "session identifier");
      if (!options.store.getSession(id)) throw new HttpError(404, "Session not found");
      const after = parseSequence(url.searchParams.get("after") ?? "0", "after", 0);
      const userMessages = history[2] === "user-messages";
      const limit = parseLimit(url.searchParams.get("limit") ?? "100", userMessages ? 1000 : 500);
      const before = url.searchParams.has("before") ? parseSequence(url.searchParams.get("before"), "before", 1) : undefined;
      const snapshot = url.searchParams.has("snapshot") ? parseSequence(url.searchParams.get("snapshot"), "snapshot", 0) : undefined;
      const tailValue = url.searchParams.get("tail");
      const tail = tailValue === "true";
      const generation = optionalBounded(url.searchParams.get("generation"), 128, "generation");
      const view = url.searchParams.get("view") ?? "all";
      const visibleValue = url.searchParams.get("visible");
      const compactValue = url.searchParams.get("compact");
      const compact = compactValue === "true";
      if ((tailValue !== null && tailValue !== "true" && tailValue !== "false") ||
          (Number(url.searchParams.has("after")) + Number(before !== undefined) + Number(tail) > 1) ||
          !["all", "conversation", "activity", "terminal", "user"].includes(view) ||
          (visibleValue !== null && visibleValue !== "true" && visibleValue !== "false") ||
          (compactValue !== null && compactValue !== "true" && compactValue !== "false")) {
        throw new HttpError(400, "Invalid pagination");
      }
      if (userMessages) {
        json(response, 200, await readHistory(id, { operation: "user-messages", options: {
          after, limit, tail,
          ...(before === undefined ? {} : { before }),
          ...(snapshot === undefined ? {} : { snapshot }),
          ...(generation === undefined ? {} : { generation }),
        } }, url), redact);
        return;
      }
      json(response, 200, await readHistory(id, { operation: "history", options: {
        after, limit, tail,
        view: userMessages ? "user" : view === "conversation" || view === "activity" || view === "terminal" || view === "user" ? view : "all",
        visible: userMessages || visibleValue === "true",
        compact,
        ...(before === undefined ? {} : { before }),
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(generation === undefined ? {} : { generation }),
      } }, url), redact);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/commands") {
      if (!request.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Expected application/json");
      const input = await body(request);
      if (input !== null && typeof input === "object" && Object.hasOwn(input, "attachments")) {
        throw new HttpError(400, "Attachments are not supported by abr input; attach files in the local Copilot terminal");
      }
      const parsed = commandSchema.safeParse(input);
      if (!parsed.success) throw new HttpError(400, "Invalid command");
      const result = await options.submit(parsed.data);
      json(response, result.status === "queued" ? 202 : 200, { result }, redact);
      return;
    }
    const commandMatch = /^\/api\/commands\/([a-f0-9-]+)$/.exec(url.pathname);
    if (request.method === "GET" && commandMatch?.[1]) {
      const command = options.store.command(commandMatch[1]);
      if (!command) throw new HttpError(404, "Command not found");
      json(response, 200, command, redact);
      return;
    }
    throw new HttpError(404, "Not found");
  }
  return server;
}

export function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const error = (failure: Error) => reject(failure);
    server.once("error", error);
    server.listen(port, host, () => { server.off("error", error); resolve(); });
  });
}

export function closeServer(server: Server): Promise<void> {
  server.closeIdleConnections();
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function decodeSegment(value: string, label: string): string {
  try { return decodeURIComponent(value); }
  catch { throw new HttpError(400, `Invalid ${label}`); }
}

function parseSequence(value: string | null, label: string, min: number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) throw new HttpError(400, `Invalid ${label}`);
  return parsed;
}

function parseLimit(value: string, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) throw new HttpError(400, "Invalid pagination");
  return parsed;
}

function optionalBounded(value: string | null, max: number, label: string): string | undefined {
  if (value === null) return undefined;
  if (value.length === 0 || value.length > max) throw new HttpError(400, `Invalid ${label}`);
  return value;
}
