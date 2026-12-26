import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { BrowserPreviews } from "./browser-previews.js";
import { createHash, randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { json as readJson } from "node:stream/consumers";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { promisify } from "node:util";
import { commandSchema, sessionAnnotationsSchema, errorMessage, type Command, type CommandResult } from "../protocol.js";
import { HttpError } from "../shared/service.js";
import { isWorkspacePath } from "../shared/workspace-path.js";
import { authorized } from "../shared/transport.js";
import type { StoreAccess } from "../storage/store-protocol.js";
import { favoriteMutationSchema } from "../protocol/favorites.js";
import { messagePinMutationSchema } from "../protocol/message-pins.js";
import { inventoryAliasSchema } from "../protocol/inventory-aliases.js";
import { projectColorMutationSchema } from "../protocol/project-colors.js";
import { readMarkerMutationSchema } from "../protocol/read-markers.js";
import { agentNotification, notificationTarget } from "../protocol/notifications.js";
import { inboxChange, inboxQuery } from "../protocol/inbox.js";
import { WebAuth, WebAuthError } from "./web-auth.js";
import type { SessionPush } from "./session-push.js";
import { AvatarError, GitHubAvatars, sessionAvatarLogin } from "./avatar.js";
import { InventoryResponses } from "./inventory.js";
import { IssueLaunches } from "./issue-launches.js";
import { HistorySourceError, historyBinding, historySession, type HistoryQuery, type HistoryRead } from "../history/history-source.js";
import { isNativeAdapter } from "../sessions/session-visibility.js";
import { validateHistoryReply } from "../history/history-rpc.js";
import { deferReplyActivity } from "../history/reply-activity.js";
import type { InteractionRead, InspectionRead } from "../sessions/session-read-rpc.js";
import { interactionSnapshotSchema } from "../protocol/interaction-protocol.js";
import { workspaceQuerySchema, workspaceReplySchema, type WorkspaceCall } from "../protocol/machine-workspace-protocol.js";
import { MAX_COMMAND_BYTES } from "../../extensions/copilot/image-input.mjs";
import { MAX_HISTORY_IMAGE_TOTAL_BYTES } from "../../extensions/copilot/message-images.mjs";
import { inspectionKindSchema, inspectionSnapshotSchema, matchesInspection, type InspectionQuery } from "../protocol/session-inspection-protocol.js";
import { teamsControlSchema, teamsAccountsSchema, teamsCheckSchema, teamsSendSchema, teamsAccountIdSchema, connectionsSchema, type TeamsService, type TeamsAccounts } from "../protocol/teams-protocol.js";
import { bridgeRequest, bridgeResponse } from "../protocol/teams-bridge.js";
import type { TeamsBridge } from "../teams/bridge-service.js";
import { connectionDeliverySchema } from "../protocol/connection-delivery.js";
import { userOverviewResponseSchema, userWindowResponseSchema } from "../protocol/navigation-protocol.js";
import { PersistenceError } from "../storage/store-persistence.js";
import { extensionReloadRequestSchema, type ExtensionReloadReply } from "../protocol/session-extension-protocol.js";
import { issueSessionLinkSchema, projectSchema, projectTargetSchema } from "../protocol/projects.js";
import { projectPatchSchema, projectViewSchema } from "../protocol/project-changes.js";
import { projectReadSchema } from "../protocol/project-context.js";
import { sendFileDownload } from "./file-download.js";
import { previewOrigins } from "../protocol/preview-origins.js";
import { version } from "../shared/version.js";
import { updateAction } from "../protocol/updates.js";
import type { UpdateCoordinator } from "../updates/coordinator.js";

function interactivePreviewPolicy(url: URL, host: string) {
  const origins = previewOrigins(url.searchParams.get("origins") ?? "", host)?.join(" ") ?? "";
  return [
    "sandbox allow-scripts", "default-src 'none'", "frame-ancestors 'self'", "form-action 'none'",
    "base-uri 'none'", "worker-src 'none'", "frame-src 'none'", "object-src 'none'",
    `script-src 'unsafe-inline' data: ${origins}`, `style-src 'unsafe-inline' data: ${origins}`,
    `img-src data: blob: ${origins}`, `font-src data: ${origins}`, `media-src data: blob: ${origins}`,
    `connect-src ${origins || "'none'"}`,
  ].map(value => value.trim()).join("; ");
}

const assets: Record<string, { file: string; type: string }> = {
  "/": { file: "./web/index.html", type: "text/html; charset=utf-8" },
  "/manifest.webmanifest": { file: "../web/manifest.webmanifest", type: "application/manifest+json" },
  "/sw.js": { file: "./web/sw.js", type: "text/javascript; charset=utf-8" },
  "/assets/erga-app-180.png": { file: "../web/assets/erga-app-180.png", type: "image/png" },
  "/assets/erga-app-192.png": { file: "../web/assets/erga-app-192.png", type: "image/png" },
  "/assets/erga-app-512.png": { file: "../web/assets/erga-app-512.png", type: "image/png" },
  "/assets/erga-app-maskable-512.png": { file: "../web/assets/erga-app-maskable-512.png", type: "image/png" },
  "/terminal-surface": { file: "../web/terminal-surface.html", type: "text/html; charset=utf-8" },
  "/file-preview-surface": { file: "../web/file-preview-surface.html", type: "text/html; charset=utf-8" },
  "/interactive-preview-surface": { file: "../web/interactive-preview-surface.html", type: "text/html; charset=utf-8" },
  "/assets/app.js": { file: "./web/assets/app.js", type: "text/javascript; charset=utf-8" },
  "/assets/terminal-runtime.js": { file: "./web/assets/terminal-runtime.js", type: "text/javascript; charset=utf-8" },
  "/assets/terminal-surface.css": { file: "./web/assets/terminal-surface.css", type: "text/css; charset=utf-8" },
  "/assets/source-view.js": { file: "./web/assets/source-view.js", type: "text/javascript; charset=utf-8" },
  "/assets/delimited-worker.js": { file: "./web/assets/delimited-worker.js", type: "text/javascript; charset=utf-8" },
  "/assets/workbook-worker.js": { file: "./web/assets/workbook-worker.js", type: "text/javascript; charset=utf-8" },
  "/assets/rds-worker.js": { file: "./web/assets/rds-worker.js", type: "text/javascript; charset=utf-8" },
  "/assets/office-worker.js": { file: "./web/assets/office-worker.js", type: "text/javascript; charset=utf-8" },
  "/assets/archive-worker.js": { file: "./web/assets/archive-worker.js", type: "text/javascript; charset=utf-8" },
  "/assets/zip-preview.js": { file: "./web/assets/zip-preview.js", type: "text/javascript; charset=utf-8" },
  "/assets/7zz.wasm": { file: "./web/assets/7zz.wasm", type: "application/wasm" },
  "/assets/heic-worker.js": { file: "./web/assets/heic-worker.js", type: "text/javascript; charset=utf-8" },
  "/assets/tiff-worker.js": { file: "./web/assets/tiff-worker.js", type: "text/javascript; charset=utf-8" },
  "/assets/pdf-engine.js": { file: "./web/assets/pdf-engine.js", type: "text/javascript; charset=utf-8" },
  "/assets/pdf.worker.min.mjs": { file: "./web/assets/pdf.worker.min.mjs", type: "text/javascript; charset=utf-8" },
  "/assets/katex.js": { file: "./web/assets/katex.js", type: "text/javascript; charset=utf-8" },
  "/assets/inter-latin-wght-normal.woff2": { file: "./web/assets/inter-latin-wght-normal.woff2", type: "font/woff2" },
  "/assets/noto-sans-sc-chinese-simplified-400-normal.woff2": { file: "./web/assets/noto-sans-sc-chinese-simplified-400-normal.woff2", type: "font/woff2" },
  "/assets/noto-sans-sc-chinese-simplified-500-normal.woff2": { file: "./web/assets/noto-sans-sc-chinese-simplified-500-normal.woff2", type: "font/woff2" },
  "/assets/index.css": { file: "./web/assets/index.css", type: "text/css; charset=utf-8" },
  "/assets/copilot.svg": { file: "../web/assets/copilot.svg", type: "image/svg+xml" },
  "/assets/erga.svg": { file: "../web/assets/erga.svg", type: "image/svg+xml" },
  "/favicon.ico": { file: "../web/assets/favicon.ico", type: "image/x-icon" },
  "/assets/favicon.ico": { file: "../web/assets/favicon.ico", type: "image/x-icon" },
  "/assets/erga-favicon.png": { file: "../web/assets/erga-favicon.png", type: "image/png" },
  "/assets/erga-pinned.svg": { file: "../web/assets/erga-pinned.svg", type: "image/svg+xml" },
  "/fonts/plex-sans-400.woff2": { file: "../node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-400-normal.woff2", type: "font/woff2" },
  "/fonts/plex-sans-500.woff2": { file: "../node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-500-normal.woff2", type: "font/woff2" },
  "/fonts/plex-sans-600.woff2": { file: "../node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-600-normal.woff2", type: "font/woff2" },
  "/fonts/plex-mono-400.woff2": { file: "../node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2", type: "font/woff2" },
  "/fonts/plex-mono-500.woff2": { file: "../node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2", type: "font/woff2" },
  "/fonts/noto-sans-sc-nav.ttf": { file: "../web/assets/noto-sans-sc-nav.ttf", type: "font/ttf" },
};
// Installed PWAs and cached stylesheets can still request the original icon URLs.
for (const [path, asset] of Object.entries(assets)) {
  if (path.startsWith("/assets/erga-") || path === "/assets/erga.svg") {
    assets[path.replace("/assets/erga", "/assets/abr")] = asset;
  }
}
for (const name of ["AMS-Regular", "Caligraphic-Bold", "Caligraphic-Regular", "Fraktur-Bold", "Fraktur-Regular",
  "Main-Bold", "Main-BoldItalic", "Main-Italic", "Main-Regular", "Math-BoldItalic", "Math-Italic",
  "SansSerif-Bold", "SansSerif-Italic", "SansSerif-Regular", "Script-Regular",
  "Size1-Regular", "Size2-Regular", "Size3-Regular", "Size4-Regular", "Typewriter-Regular"]) {
  for (const format of ["woff2", "woff", "ttf"]) {
    assets[`/assets/KaTeX_${name}.${format}`] = { file: `./web/assets/KaTeX_${name}.${format}`, type: `font/${format}` };
  }
}

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
let compressions = 0;

type Encoding = "br" | "gzip";
interface StaticAsset {
  mtimeMs: number; size: number; raw: Buffer; etag: string;
  gzip?: Buffer; br?: Buffer;
}

function responseEncoding(request?: IncomingMessage): Encoding | undefined {
  const qualities = new Map<string, number>();
  for (const value of request?.headers["accept-encoding"]?.split(",") ?? []) {
    const [coding = "", ...parameters] = value.trim().toLowerCase().split(";");
    const quality = parameters.find(parameter => /^\s*q\s*=/.test(parameter))?.split("=")[1]?.trim();
    const q = quality === undefined ? 1 : /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(quality) ? Number(quality) : 0;
    qualities.set(coding.trim(), q);
  }
  const br = qualities.get("br") ?? qualities.get("*") ?? 0;
  const gzip = qualities.get("gzip") ?? qualities.get("*") ?? 0;
  if (Math.max(br, gzip) <= 0 || (qualities.get("identity") ?? 0) > Math.max(br, gzip)) return undefined;
  return br >= gzip ? "br" : "gzip";
}

function sendResponse(response: ServerResponse, status: number, content: string | Buffer,
  headers: Record<string, string>, request?: IncomingMessage, asset?: StaticAsset): void | Promise<void> {
  const send = (data: string | Buffer, encoding?: Encoding) => {
    response.writeHead(status, {
      ...headers,
      ...(request ? { vary: "Accept-Encoding", "content-length": Buffer.byteLength(data) } : {}),
      ...(encoding ? { "content-encoding": encoding } : {}),
    });
    response.end(data);
  };
  const encoding = responseEncoding(request);
  // Cached static variants amortize compression even for small SVG and manifest assets.
  if (encoding && (asset || Buffer.byteLength(content) >= 1024)) {
    const cached = asset?.[encoding];
    if (cached) { send(cached, encoding); return; }
    if (compressions < 8) {
      compressions++;
      const compressed = encoding === "br"
        ? brotliAsync(content, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: asset ? 6 : 4 } })
        : gzipAsync(content, { level: asset ? 6 : 3 });
      return compressed.then(data => {
        if (asset) asset[encoding] = data;
        send(data, encoding);
      }).finally(() => { compressions--; });
    }
  }
  send(content);
}

function json(response: ServerResponse, status: number, value: unknown, redact?: (serialized: string) => string,
  request?: IncomingMessage): void | Promise<void> {
  const serialized = JSON.stringify(value);
  return sendJson(response, status, redact ? redact(serialized) : serialized, request);
}

function sendJson(response: ServerResponse, status: number, serialized: string, request?: IncomingMessage) {
  return sendResponse(response, status, serialized, {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
  }, request);
}

async function body(request: IncomingMessage, maximum = 256 * 1024): Promise<unknown> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > maximum) throw new HttpError(413, "Request is too large");
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new HttpError(400, "Invalid JSON body"); }
}

export interface HttpOptions {
  previews?: BrowserPreviews;
  push?: SessionPush;
  updates?: UpdateCoordinator;
  checkUpdates?: boolean;
  teams?: TeamsService;
  teamsBridge?: Pick<TeamsBridge, "request">;
  teamsAccounts?: () => Promise<TeamsAccounts>;
  token: string;
  store: StoreAccess;
  submit: (command: Command, waitForReceipt?: boolean) => Promise<CommandResult>;
  historyRead?: HistoryRead;
  interactionRead?: InteractionRead;
  inspectionRead?: InspectionRead;
  workspaceCall?: WorkspaceCall;
  web?: boolean;
  webAuth?: WebAuth;
  name: string;
}
export function createHttpService(options: HttpOptions): Server {
  const avatars = new GitHubAvatars();
  const inventories = new InventoryResponses();
  const issueLaunches = options.web ? new IssueLaunches(options.store) : undefined;
  const staticAssets = new Map<string, StaticAsset>();
  let avatarCallers = 0;
  let extensionReloadBatches = 0;
  let fileDownloads = 0;
  const webAuth = options.web ? options.webAuth ?? new WebAuth(options.token, options.store) : undefined;
  const redact = webAuth ? (serialized: string) => webAuth.redactJson(serialized) : undefined;
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.headersSent) { response.destroy(); return; }
      if (error instanceof HistorySourceError) json(response, error.httpStatus, { error: error.message, code: error.code }, redact);
      else if (error instanceof PersistenceError && error.status === 503) json(response, error.status, { error: error.message, code: "storage_unavailable" }, redact);
      else if (error instanceof HttpError || error instanceof WebAuthError || error instanceof AvatarError || error instanceof PersistenceError) json(response, error.status, { error: error.message }, redact);
      else {
        console.error(`[${options.name}] request failed: ${errorMessage(error)}`);
        json(response, 500, { error: "Internal bridge error; consult the service log" }, redact);
      }
    });
  });
  server.once("close", () => issueLaunches?.close());
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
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
    const { data, historyEpoch: epoch } = reply;
    if (url.searchParams.get("deferActivity") === "true" && "events" in data) {
      if (query.operation === "sync" && query.options.tail && query.options.excludeSubagents && "users" in data) {
        return { ...data, events: deferReplyActivity(data.events, data.users.messages), historyEpoch: epoch };
      }
      if (query.operation === "history" && query.options.before && query.options.compact && query.options.visible &&
          query.options.excludeSubagents && query.options.view === "all" && !("users" in data)) {
        return { ...deferReplyActivity(data), historyEpoch: epoch };
      }
    }
    return { ...data, historyEpoch: epoch };
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (options.previews && !options.previews.consoleRequest(request)) return options.previews.handle(request, response);
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/health") {
      json(response, 200, { status: "ok", service: options.name, version, persistence: options.store.persistenceStatus() }, redact);
      return;
    }
    const assetPath = isWorkspacePath(url.pathname) ? "/" : url.pathname;
    const asset = options.web && request.method === "GET" && Object.hasOwn(assets, assetPath) ? assets[assetPath] : undefined;
    if (asset) {
      const file = new URL(asset.file, new URL("../", import.meta.url));
      let cached: StaticAsset | undefined;
      if (assetPath !== "/") {
        const info = await stat(file);
        cached = staticAssets.get(url.pathname);
        if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
          const raw = await readFile(file);
          cached = { mtimeMs: info.mtimeMs, size: info.size, raw, etag: `W/"${createHash("sha256").update(raw).digest("hex")}"` };
          staticAssets.set(url.pathname, cached);
        }
      }
      let content = cached?.raw ?? await readFile(file);
      const styleNonce = assetPath === "/" ? randomBytes(18).toString("base64") : undefined;
      const preview = options.previews?.config;
      const domain = styleNonce && preview && (!preview.origin || request.headers.host === new URL(preview.origin).host)
        ? preview.resolve(request.headers.host).domain : "";
      const frameOrigins = domain ? ` https://*.${domain}` : "";
      if (styleNonce) content = Buffer.from(content.toString("utf8").replace("</head>",
        `<meta name="abr-style-nonce" content="${styleNonce}"><meta name="erga-preview-domain" content="${domain}"></head>`));
      const policy = url.pathname === "/interactive-preview-surface"
        ? interactivePreviewPolicy(url, request.headers.host ?? "")
        : url.pathname === "/assets/archive-worker.js"
        ? "default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'self'; frame-ancestors 'none'"
        : url.pathname === "/assets/heic-worker.js"
        ? "default-src 'none'; worker-src blob:; frame-ancestors 'none'"
        : url.pathname === "/terminal-surface"
        ? "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'none'"
        : url.pathname === "/file-preview-surface"
          ? "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-same-origin"
          : `default-src 'self'; script-src 'self'; style-src 'self'${styleNonce ? ` 'nonce-${styleNonce}'` : ""}; img-src 'self' blob:; connect-src 'self'; frame-src 'self'${frameOrigins}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
      const cacheable = url.pathname.startsWith("/assets/") || url.pathname.startsWith("/fonts/") || url.pathname === "/favicon.ico";
      const etag = cacheable ? cached?.etag : undefined;
      const compressible = asset.type.startsWith("text/") || asset.type === "image/svg+xml" || asset.type === "application/manifest+json";
      const headers = {
        "content-type": asset.type,
        "cache-control": cacheable ? "public, no-cache" : "no-store",
        "content-security-policy": policy,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...(etag ? { etag } : {}),
        ...(compressible ? { vary: "Accept-Encoding" } : {}),
      };
      if (etag && request.headers["if-none-match"]?.split(",").some(value =>
        value.trim() === "*" || value.trim().replace(/^W\//, "") === etag.slice(2))) {
        response.writeHead(304, headers);
        response.end();
        return;
      }
      return sendResponse(response, 200, content, headers, compressible ? request : undefined, cached);
    }
    if (webAuth && url.pathname === "/api/auth/login" && request.method === "POST") {
      const session = await webAuth.createSession(request);
      response.setHeader("set-cookie", session.cookie);
      json(response, 200, { authenticated: true, expiresAt: session.expiresAt, pageStateScope: session.pageStateScope }, redact);
      return;
    }
    if (webAuth && url.pathname === "/api/auth/session" && request.method === "GET") {
      const session = webAuth.authenticate(request, { requireOrigin: false });
      json(response, 200, { authenticated: true, expiresAt: session.expiresAt, pageStateScope: session.pageStateScope }, redact);
      return;
    }
    if (webAuth && url.pathname === "/api/auth/logout" && request.method === "POST") {
      const clear = webAuth.clearCookie(request);
      const owner = await webAuth.revoke(request);
      if (owner) options.previews?.invalidate(owner);
      if (owner) await options.push?.remove(owner).catch(() => {});
      response.setHeader("set-cookie", clear);
      json(response, 200, { authenticated: false }, redact);
      return;
    }
    const unsafe = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
    if (webAuth && options.previews && url.pathname === "/api/browser/settings" && (request.method === "GET" || request.method === "PUT")) {
      webAuth.authenticate(request, { requireOrigin: unsafe });
      if (request.method === "PUT") await options.previews.configure(request, await body(request, 1024));
      return json(response, 200, options.previews.config.resolve(request.headers.host), redact);
    }
    if (webAuth && url.pathname === "/api/browser" && request.method === "POST") {
      const { sessionHash } = webAuth.authenticate(request, { requireOrigin: true });
      if (!options.previews) throw new HttpError(409, "Browser previews are unavailable.");
      return json(response, 200, options.previews.issue(request, sessionHash, await body(request, 1024)), redact);
    }
    if (options.push && url.pathname === "/api/notifications/agent" && request.method === "POST") {
      if (!authorized(request, options.token)) throw new HttpError(401, "Server authorization required.");
      const parsed = agentNotification.safeParse(await body(request, 16384));
      if (!parsed.success) throw new HttpError(400, "Invalid agent notification.");
      return json(response, 200, await options.push.agent(parsed.data));
    }
    if (webAuth && options.push && url.pathname === "/api/notifications/preview" && request.method === "POST") {
      const { sessionHash } = webAuth.authenticate(request, { requireOrigin: true });
      const target = notificationTarget.safeParse(await body(request, 8192));
      if (!target.success) throw new HttpError(400, "Invalid notification target.");
      const preview = await options.push.preview(sessionHash, target.data);
      if (!preview) throw new HttpError(404, "Notification unavailable.");
      return json(response, 200, preview, redact);
    }
    if (webAuth && options.push && url.pathname === "/api/notifications/push") {
      const { sessionHash } = webAuth.authenticate(request, { requireOrigin: unsafe });
      if (request.method === "GET") {
        const key = url.searchParams.get("key");
        if (!key) return json(response, 200, { publicKey: await options.push.publicKey() });
        const details = await options.push.details(sessionHash, key);
        if (!details) throw new HttpError(404, "Notification unavailable.");
        return json(response, 200, details, redact);
      }
      if (request.method === "PUT") await options.push.register(sessionHash, await body(request, 128 * 1024));
      else if (request.method === "DELETE") await options.push.remove(sessionHash);
      else throw new HttpError(405, "Invalid notification request.");
      return json(response, 200, { ok: true });
    }
    if (!authorized(request, options.token)) {
      if (!webAuth) throw new HttpError(401, "Invalid or missing bearer token");
      webAuth.authenticate(request, { requireOrigin: unsafe });
    }
    if (options.web && url.pathname === "/api/inbox") {
      if (request.method === "GET") {
        const query = inboxQuery.safeParse(Object.fromEntries(url.searchParams));
        if (!query.success) throw new HttpError(400, "Invalid inbox query.");
        return json(response, 200, await options.store.inbox(query.data), redact, request);
      }
      if (request.method === "PUT") {
        const change = inboxChange.safeParse(await body(request, 1024));
        if (!change.success) throw new HttpError(400, "Invalid inbox action.");
        if (!await options.store.changeInbox(change.data)) throw new HttpError(404, "Notification unavailable.");
        return json(response, 200, { ok: true });
      }
      throw new HttpError(405, "Invalid inbox request.");
    }
    if (options.updates && url.pathname === "/api/updates" && (request.method === "GET" || request.method === "POST")) {
      if (request.method === "POST") {
        const parsed = updateAction.safeParse(await body(request, 512));
        if (!parsed.success) throw new HttpError(400, "Invalid update action.");
        if (parsed.data.action === "check") await options.updates.check();
        else options.updates.install(parsed.data.version);
      } else if (options.checkUpdates) {
        options.updates.refresh();
      }
      return json(response, 200, options.updates.status(), redact);
    }
    if (options.web && url.pathname === "/api/project/read" && request.method === "POST") {
      const input = projectReadSchema.safeParse(await body(request, 32768));
      if (!input.success) throw new HttpError(400, "Invalid project read");
      const { machineId, cwd, query } = input.data;
      if (!options.store.hasProject(machineId, cwd)) throw new HttpError(404, "Project is no longer available");
      const result = await options.store.readProject(input.data);
      if (!result) throw new HttpError(404, query.kind === "issue" ? "Issue not found" : "Document not found");
      return json(response, 200, result, redact, request);
    }
    if (options.web && url.pathname === "/api/project/issue-session" && request.method === "POST") {
      const link = issueSessionLinkSchema.safeParse(await body(request, 32768));
      if (!link.success) throw new HttpError(400, "Invalid issue session link");
      const session = options.store.getSession(link.data.sessionId);
      if (!session?.connected || session.generation !== link.data.generation) throw new HttpError(409, "Session changed");
      const saved = await options.store.linkIssueSession(link.data);
      if (!saved) throw new HttpError(409, "Issue or session unavailable for linking");
      return json(response, 200, { ...link.data, revision: saved.revision }, redact);
    }
    if (options.web && url.pathname === "/api/project" && (request.method === "GET" || request.method === "PUT")) {
      const input: unknown = request.method === "PUT"
        ? await readJson(request).catch(() => { throw new HttpError(400, "Invalid JSON body"); }) : undefined;
      const update = request.method === "GET" ? undefined : input && typeof input === "object" && "patch" in input
        ? projectPatchSchema.safeParse(input) : projectSchema.safeParse(input);
      const parsed = update ?? projectTargetSchema.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success) throw new HttpError(400, "Invalid project or document");
      const { machineId, cwd } = parsed.data;
      if (!options.store.hasProject(machineId, cwd)) throw new HttpError(404, "Project is no longer available");
      const mode = request.headers["x-erga-project-view"];
      if (request.method === "GET" && typeof mode === "string") {
        let view;
        try { view = projectViewSchema.parse(JSON.parse(mode)); }
        catch { throw new HttpError(400, "Invalid project view"); }
        return json(response, 200, await options.store.syncProject({ machineId, cwd }, view), redact, request);
      }
      const project = !update?.success ? await options.store.getProject({ machineId, cwd })
        : "patch" in update.data ? await options.store.patchProject(update.data) : await options.store.setProject(update.data);
      if (!project) throw new HttpError(409, "Project changed. Reload it before saving.");
      return json(response, 200, project, redact, request);
    }
    if (request.method === "GET" && url.pathname === "/api/sessions") {
      const clientVersion = optionalBounded(url.searchParams.get("version"), 64, "version");
      if (clientVersion !== undefined && !/^[a-zA-Z0-9]+$/.test(clientVersion)) throw new HttpError(400, "Invalid version");
      const sessions = options.store.sessions().filter(session => isNativeAdapter(session.adapter));
      const known = new Set(sessions.map(session => session.id));
      const annotations = Object.fromEntries(Object.entries(options.store.annotations()).filter(([id]) => known.has(id)));
      const colors = options.store.projectColors();
      const messagePins = options.store.messagePins().filter(row => known.has(row.sessionId));
      const metadata = { machines: options.store.machines(), annotations, readMarkers: options.store.readMarkers(), favorites: options.store.favorites(), aliases: options.store.aliases(),
        ...(messagePins.length ? { messagePins } : {}),
        // Older tabs strictly validate every inventory record, including folder colors.
        projectColors: request.headers["x-abr-project-icons"] === "1" ? colors : colors.map(({ icon, ...color }) => color),
        ...(options.teams ? { teams: options.teams.status(), teamsConnections: options.teams.statuses?.() ?? [options.teams.status()] } : {}) };
      return sendJson(response, 200, inventories.serialize(sessions, metadata, redact, clientVersion,
        request.headers["x-abr-session-refs"] === "1"), request);
    }
    if (options.web && url.pathname === "/api/message-pins" && request.method === "PUT") {
      const parsed = messagePinMutationSchema.safeParse(await body(request, 4096));
      if (!parsed.success) throw new HttpError(400, "Invalid message pin");
      if (!isNativeAdapter(options.store.getSession(parsed.data.sessionId)?.adapter)) throw new HttpError(404, "Session is no longer available");
      const pins = await options.store.setMessagePin(parsed.data);
      if (!pins) throw new HttpError(409, "Unpin a message before adding another.");
      return json(response, 200, pins, redact);
    }
    if (url.pathname === "/api/session-read-marker" && request.method === "PUT") {
      const parsed = readMarkerMutationSchema.safeParse(await body(request, 4096));
      if (!parsed.success) throw new HttpError(400, "Invalid session read marker");
      const marker = await options.store.setReadMarker(parsed.data);
      if (!marker) throw new HttpError(409, "The session, reply or read marker changed.");
      return json(response, 200, { marker }, redact);
    }
    if (url.pathname === "/api/project-colors" && request.method === "PUT") {
      const parsed = projectColorMutationSchema.safeParse(await body(request, 128 * 1024));
      if (!parsed.success) throw new HttpError(400, "Invalid project, color or icon");
      if (!options.store.hasProject(parsed.data.machineId, parsed.data.cwd)) throw new HttpError(404, "Project is no longer available");
      const { icon, ...color } = await options.store.setProjectColor(parsed.data);
      const projectColor = request.headers["x-abr-project-icons"] === "1" || parsed.data.icon ? { ...color, icon } : color;
      return json(response, 200, { projectColor }, redact);
    }
    if (url.pathname === "/api/inventory-aliases" && request.method === "PUT") {
      const parsed = inventoryAliasSchema.safeParse(await body(request, 128 * 1024));
      if (!parsed.success) throw new HttpError(400, "Invalid alias: use a single-line name up to 128 characters and a revision");
      const { target } = parsed.data;
      const known = target.kind === "machine"
        ? options.store.hasMachine(target.machineId)
        : options.store.hasProject(target.machineId, target.cwd);
      if (!known) throw new HttpError(404, "Alias target is no longer available");
      const alias = await options.store.setAlias(parsed.data);
      if (!alias) throw new HttpError(409, "Alias changed. Reload it before saving again.");
      json(response, 200, { alias }, redact);
      return;
    }
    if (url.pathname === "/api/favorites" && request.method === "PUT") {
      const parsed = favoriteMutationSchema.safeParse(await body(request, 128 * 1024));
      if (!parsed.success) throw new HttpError(400, "Invalid favorite target");
      const { target, starred } = parsed.data;
      if (starred && !(target.kind === "session"
        ? isNativeAdapter(options.store.getSession(target.sessionId)?.adapter) : options.store.hasProject(target.machineId, target.cwd))) {
        throw new HttpError(404, "Favorite target is no longer available");
      }
      await options.store.setFavorite(target, starred);
      json(response, 200, { favorites: options.store.favorites() }, redact);
      return;
    }
    if (url.pathname === "/api/teams/bridge" && request.method === "POST") {
      if (!options.teamsBridge) throw new HttpError(404, "Teams bridge is not configured");
      const query = bridgeRequest.safeParse(await body(request, 64 * 1024));
      if (!query.success) throw new HttpError(400, "Invalid Teams bridge request");
      return json(response, 200, bridgeResponse.parse(await options.teamsBridge.request(query.data)), redact);
    }
    const teamsAccount = () => {
      const value = url.searchParams.get("accountId");
      if (value === null) return undefined;
      const parsed = teamsAccountIdSchema.safeParse(value);
      if (!parsed.success) throw new HttpError(400, "Invalid Teams account ID");
      return parsed.data;
    };
    if (url.pathname === "/api/connections" && request.method === "GET") {
      if (!options.teams || !options.teamsAccounts) throw new HttpError(404, "Connections are unavailable on this service");
      const accounts = teamsAccountsSchema.parse(await options.teamsAccounts());
      if (accounts.status !== "unavailable") await options.teams.syncAccounts?.(accounts.accounts.flatMap(account => account.id ? [account.id] : []));
      for (const account of accounts.accounts) if (account.id && account.type === "user") options.teams.status(account.id);
      json(response, 200, connectionsSchema.parse({ teams: { accounts,
        connections: options.teams.statuses?.() ?? [options.teams.status()] } }), redact);
      return;
    }
    if (url.pathname === "/api/teams/accounts" && request.method === "GET") {
      if (!options.teamsAccounts) throw new HttpError(404, "Teams account inspection is unavailable");
      json(response, 200, teamsAccountsSchema.parse(await options.teamsAccounts()), redact);
      return;
    }
    if (url.pathname === "/api/teams/check" && request.method === "GET") {
      if (!options.teams || !options.teamsAccounts) throw new HttpError(404, "Teams checks are unavailable on this service");
      const accountId = teamsAccount();
      const [service, accounts] = await Promise.all([options.teams.health(accountId), options.teamsAccounts()]);
      json(response, 200, teamsCheckSchema.parse({ connector: "teams", connection: options.teams.status(accountId), accounts, service }), redact);
      return;
    }
    if (url.pathname === "/api/teams/send" && request.method === "POST") {
      if (!options.teams) throw new HttpError(404, "Teams is unavailable on this service");
      const query = teamsSendSchema.safeParse(await body(request, 64 * 1024));
      if (!query.success) throw new HttpError(400, "Invalid Teams message; enter 1 to 8,192 characters");
      json(response, 200, connectionDeliverySchema.parse(await options.teams.send(query.data)), redact);
      return;
    }
    if (url.pathname === "/api/teams") {
      if (!options.teams) throw new HttpError(404, "Teams is unavailable on this service");
      if (request.method === "GET") {
        const accountId = teamsAccount();
        if (!accountId && (options.teams.statuses?.().filter(status => status.sessionId).length ?? 0) > 1) {
          throw new HttpError(409, "Multiple Teams accounts are connected. Select an account.");
        }
        json(response, 200, options.teams.status(accountId), redact); return;
      }
      if (request.method === "POST") {
        const query = teamsControlSchema.safeParse(await body(request, 4096));
        if (!query.success) throw new HttpError(400, "Invalid Teams operation");
        json(response, 200, await options.teams.control(query.data), redact);
        return;
      }
      throw new HttpError(405, "Method not allowed");
    }
    const download = /^\/api\/machines\/([^/]+)\/(download|video|audio)$/.exec(url.pathname);
    if (options.web && request.method === "GET" && download?.[1]) {
      webAuth?.sameOrigin(request, false);
      if (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin")
        throw new HttpError(403, "Start downloads from the file browser");
      const machineId = decodeSegment(download[1], "machine identifier");
      if (!options.store.hasMachine(machineId)) throw new HttpError(404, "Machine not found");
      if (!options.workspaceCall) throw new HttpError(409, "Machine workspace is unavailable");
      if (fileDownloads >= 8) throw new HttpError(429, "Too many active file downloads");
      fileDownloads++;
      try { await sendFileDownload(response, url.searchParams, machineId, options.workspaceCall,
        download[2] === "download" ? undefined : { range: request.headers.range, audio: download[2] === "audio" }); }
      finally { fileDownloads--; }
      return;
    }
    const workspace = /^\/api\/machines\/([^/]+)\/workspace$/.exec(url.pathname);
    if (request.method === "POST" && workspace?.[1]) {
      webAuth?.sameOrigin(request, false);
      const machineId = decodeSegment(workspace[1], "machine identifier");
      if (!options.store.hasMachine(machineId)) throw new HttpError(404, "Machine not found");
      const parsed = workspaceQuerySchema.safeParse(await body(request, 512 * 1024));
      if (!parsed.success) throw new HttpError(400, "Invalid machine workspace request");
      try {
        if (!options.workspaceCall) throw new HttpError(409, "Machine workspace is unavailable");
        const issue = request.headers["x-erga-issue-id"];
        if (issue !== undefined && !issueLaunches) throw new HttpError(400, "Issue launches require the server");
        const reply = workspaceReplySchema.parse(issue !== undefined && issueLaunches
          ? await issueLaunches.open(machineId, issue, parsed.data, options.workspaceCall)
          : await options.workspaceCall(machineId, parsed.data));
        json(response, 200, reply, redact);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        json(response, error.status, { error: error.message, code: "machine_workspace" }, redact);
      }
      return;
    }
    const annotation = /^\/api\/sessions\/([^/]+)\/annotations$/.exec(url.pathname);
    if (request.method === "PUT" && annotation?.[1]) {
      webAuth?.sameOrigin(request, false);
      const id = decodeSegment(annotation[1], "session identifier");
      const session = options.store.getSession(id);
      if (!session || !isNativeAdapter(session.adapter)) throw new HttpError(404, "Native session not found");
      const parsed = sessionAnnotationsSchema.safeParse(await body(request));
      if (!parsed.success) throw new HttpError(400, "Invalid annotations: name max 128 characters; up to 8 unique tags of 1–32 characters; revision required");
      const value = await options.store.setAnnotations(id, parsed.data);
      if (!value) throw new HttpError(409, "Session annotations changed. Reload them before saving again.");
      json(response, 200, { annotations: value }, redact);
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
      throw new HttpError(409, "Terminal sessions are no longer supported");
    }
    const imageDetail = /^\/api\/sessions\/([^/]+)\/images\/([^/]+)\/(\d+)$/.exec(url.pathname);
    if (request.method === "GET" && imageDetail?.[1] && imageDetail[2] && imageDetail[3]) {
      const id = decodeSegment(imageDetail[1], "session identifier");
      const eventId = decodeSegment(imageDetail[2], "event identifier");
      const index = parseSequence(imageDetail[3], "image index", 0);
      const sequence = parseSequence(url.searchParams.get("sequence"), "sequence", 1);
      const before = url.searchParams.has("before") ? parseSequence(url.searchParams.get("before"), "before", 0) : undefined;
      const offset = url.searchParams.has("offset") ? parseSequence(url.searchParams.get("offset"), "offset", 0) : undefined;
      if (offset !== undefined && offset >= MAX_HISTORY_IMAGE_TOTAL_BYTES) throw new HttpError(400, "Invalid image offset");
      json(response, 200, await readHistory(id, { operation: "image", eventId, sequence, index,
        ...(before === undefined ? {} : { before }), ...(offset === undefined ? {} : { offset }) }, url), redact);
      return;
    }
    const eventDetail = /^\/api\/sessions\/([^/]+)\/events\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && eventDetail?.[1] && eventDetail[2]) {
      const id = decodeSegment(eventDetail[1], "session identifier");
      const eventId = decodeSegment(eventDetail[2], "event identifier");
      const session = options.store.getSession(id);
      if (!session) throw new HttpError(404, "Session not found");
      if (eventId.length === 0 || eventId.length > 128) throw new HttpError(400, "Invalid event identifier");
      const sequence = url.searchParams.has("sequence") ? parseSequence(url.searchParams.get("sequence")!, "sequence", 1) : undefined;
      const offset = url.searchParams.has("offset") ? parseSequence(url.searchParams.get("offset"), "offset", 0) : undefined;
      if (offset !== undefined && (!sequence || !url.searchParams.get("historyEpoch") ||
          !["claude", "codex"].includes(session.adapter))) {
        throw new HttpError(400, "Message segments require a supported session, sequence and historyEpoch");
      }
      await json(response, 200, await readHistory(id, { operation: "event", eventId, ...(sequence === undefined ? {} : { sequence }),
        ...(offset === undefined ? {} : { offset }) }, url), redact, request);
      return;
    }
    const toolDetail = /^\/api\/sessions\/([^/]+)\/tool-calls\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && toolDetail?.[1] && toolDetail[2]) {
      const id = decodeSegment(toolDetail[1], "session identifier");
      const toolCallId = decodeSegment(toolDetail[2], "tool call identifier");
      if (!options.store.getSession(id)) throw new HttpError(404, "Session not found");
      const generation = optionalBounded(url.searchParams.get("generation"), 128, "generation");
      const agentId = optionalBounded(url.searchParams.get("agentId"), 256, "agentId");
      const eventId = optionalBounded(url.searchParams.get("eventId"), 128, "eventId");
      if (toolCallId.length === 0 || toolCallId.length > 256) throw new HttpError(400, "Invalid tool call identifier");
      if (generation !== undefined) throw new HistorySourceError("Native tool details require historyEpoch, not a generation filter", 409, "history_changed");
      await json(response, 200, await readHistory(id, {
        operation: "tool-details", toolCallId, ...(agentId === undefined ? {} : { agentId }),
        ...(eventId === undefined ? {} : { eventId }),
      }, url), redact, request);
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
      await json(response, 200, await readHistory(id, { operation: "search", options: {
        q, after, tail, limit,
        ...(before === undefined ? {} : { before }),
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(generation === undefined ? {} : { generation }),
      } }, url), redact, request);
      return;
    }
    const inspection = /^\/api\/sessions\/([^/]+)\/inspect$/.exec(url.pathname);
    if (request.method === "GET" && inspection?.[1]) {
      const id = decodeSegment(inspection[1], "session identifier");
      const generation = optionalBounded(url.searchParams.get("generation"), 128, "generation");
      const kind = inspectionKindSchema.safeParse(url.searchParams.get("kind"));
      if (!kind.success) throw new HttpError(400, "Invalid session data kind");
      const taskId = optionalBounded(url.searchParams.get("taskId"), 256, "task ID");
      const startedAt = optionalBounded(url.searchParams.get("startedAt"), 128, "task start");
      if (taskId && kind.data !== "tasks" || startedAt && !taskId) throw new HttpError(400, "Invalid shell task request");
      const query: InspectionQuery = taskId ? { kind: "tasks", shell: { id: taskId, startedAt } } : kind.data;
      const session = options.store.getSession(id);
      if (!session) throw new HttpError(404, "Session not found");
      if (!generation || generation !== session.generation || session.adapter !== "extension" || !session.connected ||
          (taskId && !session.capabilities.shellDetails) || !session.capabilities.inspection?.includes(kind.data) || !options.inspectionRead) throw new HttpError(409, "Session data is unavailable; reload the updated extension");
      const snapshot = inspectionSnapshotSchema.safeParse(await options.inspectionRead(session, query));
      if (!snapshot.success || !matchesInspection(snapshot.data, query) || Buffer.byteLength(JSON.stringify(snapshot.data)) > 128 * 1024) throw new HttpError(502, "Invalid session data response");
      const current = options.store.getSession(id);
      if (!current?.connected || !current.capabilities.inspection?.includes(kind.data) || historyBinding(current) !== historyBinding(session)) throw new HttpError(409, "Session binding changed during read");
      json(response, 200, { sessionId: id, generation, snapshot: snapshot.data }, redact);
      return;
    }
    const interactions = /^\/api\/sessions\/([^/]+)\/interactions$/.exec(url.pathname);
    if (request.method === "GET" && interactions?.[1]) {
      const id = decodeSegment(interactions[1], "session identifier");
      const generation = optionalBounded(url.searchParams.get("generation"), 128, "generation");
      const session = options.store.getSession(id);
      if (!session) throw new HttpError(404, "Session not found");
      if (!generation || generation !== session.generation || !isNativeAdapter(session.adapter) || !session.connected) {
        throw new HttpError(409, "Session binding changed or is unavailable");
      }
      if (!session.capabilities.interactions || !options.interactionRead) throw new HttpError(409, "Reload the updated extension to handle pending requests on the web");
      const snapshot = interactionSnapshotSchema.safeParse(await options.interactionRead(session));
      if (!snapshot.success || Buffer.byteLength(JSON.stringify(snapshot.data)) > 128 * 1024) throw new HttpError(502, "Invalid pending-request response");
      const current = options.store.getSession(id);
      if (!current?.connected || historyBinding(current) !== historyBinding(session)) throw new HttpError(409, "Session binding changed during interaction read");
      json(response, 200, { sessionId: id, generation, ...snapshot.data }, redact);
      return;
    }
    const navigation = /^\/api\/sessions\/([^/]+)\/(user-overview|user-window)$/.exec(url.pathname);
    if (request.method === "GET" && navigation?.[1]) {
      const id = decodeSegment(navigation[1], "session identifier");
      if (navigation[2] === "user-overview" && url.searchParams.has("includeWindow")) {
        // Keep the extra window opt-in for older clients with strict response schemas.
        const requested = url.searchParams.get("includeWindow");
        if (requested !== "true" && requested !== "false") throw new HttpError(400, "Invalid navigation window flag");
        if (requested === "true") {
          const binding = historyBinding(historySession(options.store.getSession(id)));
          const overview = userOverviewResponseSchema.parse(await readHistory(id, { operation: "user-overview" }, url));
          if (overview.complete !== false && overview.total > overview.samples.length) {
            const windowUrl = new URL(url);
            windowUrl.searchParams.set("historyEpoch", overview.historyEpoch);
            const offset = Math.floor((overview.total - 1) / 48) * 48;
            const { historyEpoch, ...window } = userWindowResponseSchema.parse(await readHistory(id, {
              operation: "user-window", options: { offset, limit: 48 },
            }, windowUrl));
            if (historyEpoch !== overview.historyEpoch) throw new HistorySourceError("Native navigation changed", 409, "history_changed");
            if (window.complete !== false && window.total === overview.total && window.highWatermark === overview.highWatermark) {
              overview.window = window;
            }
          }
          if (historyBinding(historySession(options.store.getSession(id))) !== binding) throw new HistorySourceError("Session binding changed during navigation read", 409);
          await json(response, 200, overview, redact, request);
          return;
        }
      }
      const query: HistoryQuery = navigation[2] === "user-overview" ? { operation: "user-overview" } : {
        operation: "user-window", options: {
          offset: parseSequence(url.searchParams.get("offset") ?? "0", "offset", 0),
          limit: parseLimit(url.searchParams.get("limit") ?? "48", 64),
          ...(url.searchParams.get("q")?.trim() ? { q: optionalBounded(url.searchParams.get("q")!.trim(), 256, "query")! } : {}),
        },
      };
      await json(response, 200, await readHistory(id, query, url), redact, request);
      return;
    }
    const sync = /^\/api\/sessions\/([^/]+)\/(sync|bootstrap)$/.exec(url.pathname);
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
      const tailValue = url.searchParams.get("tail");
      const tail = sync[2] === "bootstrap" || tailValue === "true";
      const excludeSubagentsValue = url.searchParams.get("excludeSubagents");
      const excludeSubagents = excludeSubagentsValue === "true";
      const excludeToolsValue = url.searchParams.get("excludeTools");
      const excludeTools = excludeToolsValue === "true";
      if ((tailValue !== null && tailValue !== "true" && tailValue !== "false") ||
          (excludeSubagentsValue !== null && excludeSubagentsValue !== "true" && excludeSubagentsValue !== "false") ||
          (excludeToolsValue !== null && excludeToolsValue !== "true" && excludeToolsValue !== "false") ||
          (tail && (url.searchParams.has("after") || url.searchParams.has("usersAfter") || searchAfter !== undefined || q !== undefined))) {
        throw new HttpError(400, "Invalid sync pagination");
      }
      await json(response, 200, await readHistory(id, { operation: "sync", options: {
        after, usersAfter, limit,
        ...(tail ? { tail: true } : {}),
        ...(excludeSubagents ? { excludeSubagents: true } : {}),
        ...(excludeTools ? { excludeTools: true } : {}),
        ...(searchAfter === undefined ? {} : { searchAfter }),
        ...(generation === undefined ? {} : { generation }),
        ...(q === undefined ? {} : { q }),
      } }, url), redact, request);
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
      const excludeSubagentsValue = url.searchParams.get("excludeSubagents");
      const excludeSubagents = excludeSubagentsValue === "true";
      const excludeToolsValue = url.searchParams.get("excludeTools");
      const excludeTools = excludeToolsValue === "true";
      const agentId = optionalBounded(url.searchParams.get("agentId"), 256, "agentId");
      const parentToolCallId = optionalBounded(url.searchParams.get("parentToolCallId"), 256, "parentToolCallId");
      if ((tailValue !== null && tailValue !== "true" && tailValue !== "false") ||
          (Number(url.searchParams.has("after")) + Number(before !== undefined) + Number(tail) > 1) ||
          !["all", "conversation", "activity", "terminal", "user"].includes(view) ||
          (visibleValue !== null && visibleValue !== "true" && visibleValue !== "false") ||
          (compactValue !== null && compactValue !== "true" && compactValue !== "false") ||
          (excludeSubagentsValue !== null && excludeSubagentsValue !== "true" && excludeSubagentsValue !== "false") ||
          (excludeToolsValue !== null && excludeToolsValue !== "true" && excludeToolsValue !== "false") ||
          (agentId !== undefined && agentId.trim().length === 0) ||
          (parentToolCallId !== undefined && parentToolCallId.trim().length === 0) ||
          (excludeSubagents && (agentId !== undefined || parentToolCallId !== undefined)) ||
          (userMessages && (excludeSubagentsValue !== null || excludeToolsValue !== null || agentId !== undefined || parentToolCallId !== undefined))) {
        throw new HttpError(400, "Invalid pagination");
      }
      if (userMessages) {
        await json(response, 200, await readHistory(id, { operation: "user-messages", options: {
          after, limit, tail,
          ...(before === undefined ? {} : { before }),
          ...(snapshot === undefined ? {} : { snapshot }),
          ...(generation === undefined ? {} : { generation }),
        } }, url), redact, request);
        return;
      }
      await json(response, 200, await readHistory(id, { operation: "history", options: {
        after, limit, tail,
        view: userMessages ? "user" : view === "conversation" || view === "activity" || view === "terminal" || view === "user" ? view : "all",
        visible: userMessages || visibleValue === "true",
        compact,
        ...(excludeSubagents ? { excludeSubagents: true } : {}),
        ...(excludeTools ? { excludeTools: true } : {}),
        ...(agentId === undefined ? {} : { agentId }),
        ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
        ...(before === undefined ? {} : { before }),
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(generation === undefined ? {} : { generation }),
      } }, url), redact, request);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/sessions/extensions/reload") {
      if (!request.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Expected application/json");
      const parsed = extensionReloadRequestSchema.safeParse(await body(request, 64 * 1024));
      if (!parsed.success) throw new HttpError(400, "Invalid extension reload targets; provide 1-64 unique sessions and command IDs");
      if (extensionReloadBatches >= 2) throw new HttpError(429, "Too many extension reload batches");
      extensionReloadBatches++;
      try {
        const results: ExtensionReloadReply["results"] = [];
        const deadline = Date.now() + 30000;
        // Stop admitting new work after disconnect/deadline; claimed commands are never resent.
        for (const target of parsed.data.targets) {
          if (request.aborted || response.destroyed || Date.now() >= deadline) {
            results.push({ ...target, status: "not_sent", error: "Batch ended before this target was submitted" });
            continue;
          }
          try {
            const receipt = await options.submit({ id: target.commandId, sessionId: target.sessionId,
              generation: target.generation, kind: "slash", text: "/extensions reload" });
            if (receipt.commandId !== target.commandId || receipt.sessionId !== target.sessionId || receipt.generation !== target.generation) {
              throw new HttpError(409, "Command ID belongs to another binding; query its existing receipt");
            }
            results.push({ ...target, status: "submitted", receipt });
          } catch (error) {
            if (error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
              results.push({ ...target, status: "not_sent", error: error.message.slice(0, 4096) });
            } else {
              console.error(`[${options.name}] extension reload outcome unconfirmed: ${errorMessage(error)}`);
              results.push({ ...target, status: "unconfirmed", error: "Submission outcome unconfirmed. Query this command ID; no automatic retry." });
            }
          }
        }
        json(response, 200, { results }, redact);
      } finally { extensionReloadBatches--; }
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/commands") {
      if (!request.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Expected application/json");
      const input = await body(request, MAX_COMMAND_BYTES);
      const parsed = commandSchema.safeParse(input);
      if (!parsed.success) throw new HttpError(400, "Invalid command");
      const result = await options.submit(parsed.data, request.headers["x-abr-wait-receipt"] === "1");
      json(response, result.status === "queued" ? 202 : 200, { result }, redact);
      return;
    }
    const commandMatch = /^\/api\/commands\/([a-f0-9-]+)$/.exec(url.pathname);
    if (request.method === "GET" && commandMatch?.[1]) {
      const command = await (request.headers["x-abr-receipt-only"] === "1"
        ? options.store.commandReceipt(commandMatch[1])
        : options.store.command(commandMatch[1]));
      if (!command) throw new HttpError(404, "Command not found");
      json(response, 200, command, redact);
      return;
    }
    throw new HttpError(404, "Not found");
  }
  return server;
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
