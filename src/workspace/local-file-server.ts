import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { HttpError, closeServer, listen } from "../shared/service.js";
import { WebAuth } from "../http/web-auth.js";
import { authorized } from "../shared/transport.js";
import type { StoreAccess } from "../storage/store-protocol.js";
import type { Session } from "../protocol.js";
import { workspaceReplySchema, type WorkspaceCall, type WorkspaceReply } from "../protocol/machine-workspace-protocol.js";
import { localFileReference, FILE_SERVE_CHUNK_BYTES } from "../protocol/local-report-protocol.js";

type Chunk = Extract<WorkspaceReply, { operation: "file-serve" }>;
interface Mount { sessionId: string; generation: string; cwd: string; machineId: string; root: string; expires: number }
const TTL = 60 * 60 * 1000;
export class LocalFileServer {
  readonly server = createServer((request, response) => {
    void this.serve(request, response).catch(error => {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      const code = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : 500;
      response.writeHead(code, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end(code === 401 ? "Sign in to abr, then reopen the file link." : error instanceof HttpError ? error.message : "Local file is unavailable.");
    });
  });
  private readonly mounts = new Map<string, Mount>();
  private active = 0;
  private stopping = false;
  constructor(private readonly token: string, private readonly store: StoreAccess, private readonly call: WorkspaceCall,
    private readonly auth = new WebAuth(token, store)) {
    this.server.requestTimeout = 15000;
    this.server.headersTimeout = 10000;
    this.server.maxHeadersCount = 64;
  }
  start(host: string, port: number) { return listen(this.server, host, port); }
  async close() {
    this.stopping = true; this.mounts.clear();
    this.server.closeAllConnections();
    if (this.server.listening) await closeServer(this.server);
  }
  private authenticate(request: IncomingMessage) {
    this.auth.sameOrigin(request, false);
    if (!authorized(request, this.token)) this.auth.authenticate(request, { requireOrigin: false });
  }
  private binding(mount: Mount) {
    const session = this.store.getSession(mount.sessionId);
    if (this.stopping || !session || session.generation !== mount.generation || session.cwd !== mount.cwd || session.machineId !== mount.machineId) {
      throw new HttpError(409, "Session changed. Reopen the local file link.");
    }
  }
  private async chunk(mount: Mount, path: string, offset: number, length: number, revision?: string): Promise<Chunk> {
    this.binding(mount);
    const reply = workspaceReplySchema.parse(await this.call(mount.machineId, {
      operation: "file-serve", cwd: mount.root, root: mount.root, path, offset, length, ...(revision ? { revision } : {}),
    }));
    this.binding(mount);
    if (reply.operation !== "file-serve" || reply.offset !== offset || revision && reply.revision !== revision) throw new HttpError(502, "Invalid local file response.");
    return reply;
  }
  async open(session: Session, href: string, request: IncomingMessage, origin: string) {
    this.authenticate(request);
    let publicOrigin: URL, host: URL;
    try { publicOrigin = new URL(origin); host = new URL(`http://${request.headers.host}`); }
    catch { throw new HttpError(400, "Invalid file service origin."); }
    const address = this.server.address();
    if (!["http:", "https:"].includes(publicOrigin.protocol) || publicOrigin.hostname !== host.hostname ||
        publicOrigin.username || publicOrigin.password || publicOrigin.origin !== origin || !address || typeof address === "string") {
      throw new HttpError(400, "Invalid file service origin.");
    }
    if (Number(publicOrigin.port || (publicOrigin.protocol === "https:" ? 443 : 80)) === address.port) {
      throw new HttpError(409, "The file service must use a separate origin.");
    }
    const reference = localFileReference(href);
    if (!reference) throw new HttpError(400, "This is not a local file link.");
    const capabilities = await this.call(session.machineId, { operation: "file-capabilities" });
    if (capabilities.operation !== "file-capabilities" || !capabilities.fileServing) throw new HttpError(409, "Update the owning daemon to serve local files.");
    const file = workspaceReplySchema.parse(await this.call(session.machineId, {
      operation: "file-serve", path: reference.path, cwd: session.cwd, offset: 0, length: 0,
    }));
    if (file.operation !== "file-serve") throw new HttpError(502, "Invalid local file response.");
    const mount: Mount = { sessionId: session.id, generation: session.generation, machineId: session.machineId,
      cwd: session.cwd, root: file.root, expires: Date.now() + TTL };
    this.binding(mount);
    for (const [id, entry] of this.mounts) if (entry.expires < Date.now()) this.mounts.delete(id);
    if (this.mounts.size >= 128) this.mounts.delete(this.mounts.keys().next().value!);
    const id = randomUUID();
    this.mounts.set(id, mount);
    publicOrigin.port = String(address.port);
    publicOrigin.pathname = `/files/${id}/${encodeURIComponent(file.name)}`;
    publicOrigin.search = reference.search ?? "";
    publicOrigin.hash = reference.fragment;
    return publicOrigin.href;
  }
  private async serve(request: IncomingMessage, response: ServerResponse) {
    if (!["GET", "HEAD"].includes(request.method ?? "")) throw new HttpError(405, "Only file reads are supported.");
    this.authenticate(request);
    if (this.active >= 8) throw new HttpError(429, "Too many active file transfers.");
    response.setTimeout(30000, () => response.destroy());
    const url = new URL(request.url ?? "/", "http://localhost");
    const match = /^\/files\/([a-f0-9-]{36})\/(.*)$/.exec(url.pathname);
    if (!match) {
      let referrer: URL | undefined;
      try { if (request.headers.referer) referrer = new URL(request.headers.referer); } catch {}
      const source = referrer && referrer.host === request.headers.host && /^\/files\/([a-f0-9-]{36})\//.exec(referrer.pathname);
      if (source && this.mounts.has(source[1]!) && !url.pathname.startsWith("/files/")) {
        response.writeHead(302, { location: `/files/${source[1]}${url.pathname}${url.search}`, "cache-control": "no-store" });
        response.end(); return;
      }
      throw new HttpError(404, "File link not found.");
    }
    const mount = this.mounts.get(match[1]!);
    if (!mount || mount.expires < Date.now()) throw new HttpError(410, "File link expired. Open it again from abr.");
    let path: string;
    try { path = decodeURIComponent(match[2]!); } catch { throw new HttpError(400, "Invalid file path."); }
    if (!path || path.endsWith("/")) path += "index.html";
    if (!path || path.startsWith("/") || path.startsWith("\\") || /^[a-z]:/i.test(path) || /[\u0000-\u001f\u007f]/u.test(path)) throw new HttpError(400, "Invalid file path.");
    this.active++;
    try {
      mount.expires = Date.now() + TTL;
      const file = await this.chunk(mount, path, 0, 0);
      if (response.destroyed) return;
      const range = fileRange(request.headers.range, file.size);
      if (!range) {
        response.writeHead(416, { "content-range": `bytes */${file.size}`, "content-length": 0 });
        response.end(); return;
      }
      response.writeHead(request.headers.range ? 206 : 200, {
        "content-type": file.mime, "content-length": range.length, "accept-ranges": "bytes", "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(request.headers.range ? { "content-range": `bytes ${range.start}-${range.start + range.length - 1}/${file.size}` } : {}),
      });
      if (request.method === "HEAD") { response.end(); return; }
      let offset = range.start, remaining = range.length;
      while (remaining && !response.destroyed) {
        this.authenticate(request);
        const reply = await this.chunk(mount, path, offset, Math.min(remaining, FILE_SERVE_CHUNK_BYTES), file.revision);
        if (response.destroyed) return;
        const bytes = Buffer.from(reply.data, "base64");
        if (reply.size !== file.size || !bytes.length || bytes.length > Math.min(remaining, FILE_SERVE_CHUNK_BYTES)) {
          throw new HttpError(502, "File transfer was incomplete.");
        }
        offset += bytes.length; remaining -= bytes.length;
        if (!response.write(bytes) && !await drained(response)) return;
      }
      if (!response.destroyed) response.end();
    } finally { this.active--; }
  }
}

function fileRange(header: string | undefined, size: number): { start: number; length: number } | null {
  if (!header) return { start: 0, length: size };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !size || !match[1] && !match[2]) return null;
  if (!match[1]) {
    const count = Number(match[2]);
    return Number.isSafeInteger(count) && count > 0 ? { start: Math.max(0, size - count), length: Math.min(count, size) } : null;
  }
  const start = Number(match[1]), end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return null;
  return { start, length: end - start + 1 };
}
function drained(response: ServerResponse): Promise<boolean> {
  return new Promise(resolve => {
    const cleanup = () => { response.off("drain", ready); response.off("close", closed); response.off("error", closed); };
    const ready = () => { cleanup(); resolve(true); }, closed = () => { cleanup(); resolve(false); };
    response.once("drain", ready); response.once("close", closed); response.once("error", closed);
    if (response.destroyed) closed();
  });
}
