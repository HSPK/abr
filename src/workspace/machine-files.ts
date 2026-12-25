import { constants, type BigIntStats, type Dirent } from "node:fs";
import { link, lstat, mkdir, open, opendir, realpath, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve, dirname, basename, join, sep, extname } from "node:path";
import { randomUUID } from "node:crypto";
import { platform } from "node:os";
import { HttpError } from "../shared/service.js";
import type { WorkspaceQuery, WorkspaceReply } from "../protocol/machine-workspace-protocol.js";
import { FILE_SERVE_CHUNK_BYTES, FILE_UPLOAD_MAX_BYTES } from "../protocol/local-report-protocol.js";

type Directory = Extract<WorkspaceReply, { operation: "directory" }>;
type Entry = Directory["entries"][number];
type Query = Extract<WorkspaceQuery, { operation: "directory" }>;
type UploadQuery = Extract<WorkspaceQuery, { operation: "file-upload-chunk" }>;
type UploadReply = Extract<WorkspaceReply, { operation: "file-upload-chunk" }>;
interface Index { revision: string; signature: string; created: number; entries: Entry[]; bytes: number; orderKey?: string }
interface ActiveUpload {
  id: string; directory: string; parentDir: string; relativePath: string; tempPath: string; finalPath: string;
  size: number; written: number; overwrite: boolean; handle: FileHandle; lastActivity: number;
}
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const CACHE_BYTES = 16 * 1024 * 1024;
const MAX_ACTIVE_UPLOADS = 8;
const UPLOAD_IDLE_MS = 5 * 60 * 1000;
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const fileRevision = (info: BigIntStats) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

export class MachineFiles {
  private readonly cache = new Map<string, Index>();
  private readonly pending = new Map<string, Promise<Index>>();
  private readonly uploads = new Map<string, ActiveUpload>();
  private readonly uploadSweep: NodeJS.Timeout;
  private closed = false;
  constructor(readonly root: string) {
    this.uploadSweep = setInterval(() => {
      const now = Date.now();
      for (const [id, upload] of this.uploads) {
        if (now - upload.lastActivity > UPLOAD_IDLE_MS) void this.cleanupUpload(id);
      }
    }, 60000);
    this.uploadSweep.unref();
  }
  async resolve(path = this.root): Promise<string> {
    return realpath(isAbsolute(path) ? path : resolve(this.root, path));
  }
  async resolveWorkspace(path?: string): Promise<string> {
    const target = await this.resolve(path);
    const delta = relative(this.root, target);
    if (delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) throw new HttpError(403, "Start directory is outside this machine's configured workspace");
    return target;
  }
  private async signature(path: string) {
    const info = await stat(path, { bigint: true });
    if (!info.isDirectory()) throw new HttpError(400, "Choose a directory");
    return fileRevision(info);
  }
  async directory(query: Query): Promise<Directory> {
    const path = await this.resolve(query.path);
    const signature = await this.signature(path);
    const q = query.q?.trim().toLowerCase() ?? "", hidden = query.hidden ?? false;
    const key = JSON.stringify([path, q, hidden]);
    let index = this.cache.get(key);
    if (index && (index.signature !== signature || Date.now() - index.created > 30000 || query.refresh)) {
      this.cache.delete(key); index = undefined;
    }
    if (query.revision && query.revision !== index?.revision) throw new HttpError(409, "Directory listing changed or expired. Refresh before continuing.");
    if (!index) {
      let pending = this.pending.get(key);
      if (!pending) {
        if (this.pending.size >= 2) throw new HttpError(429, "Too many directory scans. Wait and retry.");
        pending = this.scan(path, signature, q, hidden).then(result => {
          if (this.closed) throw new HttpError(409, "Machine workspace is stopping");
          this.cache.set(key, result);
          let bytes = [...this.cache.values()].reduce((sum, item) => sum + item.bytes, 0);
          while (this.cache.size > 4 || bytes > CACHE_BYTES) {
            const oldest = this.cache.keys().next().value!;
            bytes -= this.cache.get(oldest)!.bytes; this.cache.delete(oldest);
          }
          return result;
        }).finally(() => this.pending.delete(key));
        this.pending.set(key, pending);
      }
      index = await pending;
    } else {
      this.cache.delete(key); this.cache.set(key, index);
    }
    const sort = query.sort ?? "name", order = query.order ?? "asc";
    const orderKey = `${sort}:${order}`;
    if (index.orderKey !== orderKey) {
      const direction = order === "asc" ? 1 : -1;
      index.entries.sort((a, b) => {
        const directory = Number(b.kind === "directory") - Number(a.kind === "directory");
        if (directory) return directory;
        const av = sort === "size" ? a.size : sort === "modified" ? a.modified : a.name;
        const bv = sort === "size" ? b.size : sort === "modified" ? b.modified : b.name;
        if (av === null && bv !== null) return 1;
        if (bv === null && av !== null) return -1;
        const compared = typeof av === "number" && typeof bv === "number" ? av - bv : collator.compare(String(av ?? ""), String(bv ?? ""));
        return direction * (compared || collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      });
      index.orderKey = orderKey;
    }
    const entries = index.entries.slice(query.offset, query.offset + 200);
    const reply: Directory = { operation: "directory", root: this.root, path, parent: path === dirname(path) ? null : dirname(path),
      revision: index.revision, ...(query.trackRevision ? { signature } : {}), sort, order, total: index.entries.length, offset: query.offset,
      nextOffset: query.offset + entries.length < index.entries.length ? query.offset + entries.length : null, entries };
    if (Buffer.byteLength(JSON.stringify(reply)) > 512 * 1024) throw new HttpError(429, "Directory page exceeds the transfer budget. Narrow the name filter.");
    return reply;
  }
  private async scan(path: string, signature: string, q: string, hidden: boolean): Promise<Index> {
    const entries: Entry[] = [];
    let scanned = 0, bytes = 0;
    let batch: Dirent[] = [];
    const flush = async () => {
      const items = await Promise.all(batch.map(async entry => {
        const filename = join(path, entry.name);
        const kind = entry.isDirectory() ? "directory" : entry.isFile() ? "file" : entry.isSymbolicLink() ? "link" : "other";
        const info = await lstat(filename).catch(() => undefined);
        return { name: entry.name, path: filename, kind,
          size: info?.isFile() ? info.size : null, modified: info ? info.mtime.toISOString() : null } satisfies Entry;
      }));
      batch = [];
      for (const entry of items) {
        bytes += 512 + 2 * (entry.path.length + entry.name.length);
        if (entries.length >= 20000 || bytes > MAX_INDEX_BYTES) throw new HttpError(429, "Directory is too large to index. Filter by name or open a subdirectory.");
        entries.push(entry);
      }
    };
    for await (const entry of await opendir(path)) {
      if (this.closed) throw new HttpError(409, "Machine workspace is stopping");
      if (++scanned > 250000) throw new HttpError(429, "Directory scan limit reached. Open a smaller directory.");
      if ((!hidden && entry.name.startsWith(".")) || (q && !entry.name.toLowerCase().includes(q))) continue;
      batch.push(entry);
      if (batch.length === 8) await flush();
    }
    await flush();
    if (await this.signature(path) !== signature) throw new HttpError(409, "Directory changed while reading. Refresh its listing.");
    return { revision: randomUUID(), signature, created: Date.now(), entries, bytes };
  }
  async fileStat(requested: string, directory = false): Promise<Extract<WorkspaceReply, { operation: "file-stat" }>> {
    const path = await this.resolve(requested);
    if (directory) return { operation: "file-stat", path, revision: await this.signature(path) };
    const info = await stat(path, { bigint: true });
    if (!info.isFile()) throw new HttpError(400, "Only regular files can be previewed");
    return { operation: "file-stat", path, revision: fileRevision(info) };
  }
  async file(requested: string, line?: number, limit = 65536, trackRevision = false): Promise<Extract<WorkspaceReply, { operation: "file" | "file-window" | "file-document" }>> {
    const path = await this.resolve(requested);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat({ bigint: true }), size = Number(info.size);
      if (!info.isFile()) throw new HttpError(400, "Only regular files can be previewed");
      if (platform() === "linux") await this.resolve(await realpath(`/proc/self/fd/${file.fd}`));
      const buffer = Buffer.alloc(line ? Math.min(size, 2 * 1024 * 1024) : limit);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const bytes = buffer.subarray(0, bytesRead);
      let content = "", binary = bytes.includes(0);
      if (!binary) {
        try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: size > bytesRead }); }
        catch { binary = true; }
      }
      let startLine = 1, start = 0;
      if (line && !binary) {
        const previous: { line: number; offset: number }[] = [];
        previous[1] = { line: 1, offset: 0 };
        while (startLine < line) {
          const next = content.indexOf("\n", start);
          if (next < 0) throw new HttpError(409, "Requested line is outside the current bounded preview. Refresh the search.");
          start = next + 1; startLine++;
          previous[startLine % 41] = { line: startLine, offset: start };
        }
        const end = content.indexOf("\n", start);
        if ((end < 0 ? content.length : end) - start <= 32768) {
          const first = previous.filter(item => start - item.offset <= 16384).sort((a, b) => a.offset - b.offset)[0];
          if (first) { start = first.offset; startLine = first.line; }
        }
      }
      const remaining = content.length - start;
      content = content.slice(start, start + limit);
      while (Buffer.byteLength(JSON.stringify(content)) > 480 * 1024) content = content.slice(0, Math.floor(content.length / 2));
      const data = { path, content, binary, size, truncated: size > bytesRead || start > 0 || remaining > content.length,
        ...(trackRevision ? { revision: fileRevision(info) } : {}) };
      return line ? { operation: "file-window", ...data, startLine } : { operation: limit > 65536 ? "file-document" : "file", ...data };
    } finally { await file.close(); }
  }
  async serve(query: Extract<WorkspaceQuery, { operation: "file-serve" }>): Promise<Extract<WorkspaceReply, { operation: "file-serve" }>> {
    if (!isAbsolute(query.cwd)) throw new HttpError(400, "Session working directory is unavailable");
    const path = await this.resolve(isAbsolute(query.path) ? query.path : resolve(query.cwd, query.path));
    const root = query.root ? await this.resolve(query.root) : dirname(path);
    if (query.root && root !== query.root) throw new HttpError(409, "Served directory changed. Reopen the link.");
    const within = (value: string) => {
      const delta = relative(root, value);
      if (delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) throw new HttpError(403, "File is outside the served directory");
    };
    within(path);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat({ bigint: true }), size = Number(info.size);
      if (!info.isFile() || !Number.isSafeInteger(size)) throw new HttpError(400, "Only regular files can be served");
      if (platform() === "linux") within(await realpath(`/proc/self/fd/${file.fd}`));
      const revision = fileRevision(info);
      if (query.revision && query.revision !== revision) throw new HttpError(409, "File changed during transfer. Reload it.");
      const length = Math.min(FILE_SERVE_CHUNK_BYTES, query.length, Math.max(0, size - query.offset));
      const buffer = Buffer.alloc(length);
      const { bytesRead } = length ? await file.read(buffer, 0, length, query.offset) : { bytesRead: 0 };
      if (bytesRead) {
        const after = await file.stat({ bigint: true });
        if (after.size !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs) {
          throw new HttpError(409, "File changed during transfer. Reload it.");
        }
      }
      return { operation: "file-serve", path, root, name: basename(path), mime: servedFileType(path), size,
        offset: query.offset, revision, data: buffer.subarray(0, bytesRead).toString("base64") };
    } finally { await file.close(); }
  }
  async asset(rootPath: string, basePath: string, url: string, interactive = false): Promise<Extract<WorkspaceReply, { operation: "asset" }>> {
    const root = await this.resolve(rootPath), base = await this.resolve(basePath);
    const within = (value: string) => {
      const delta = relative(root, value);
      if (delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) throw new HttpError(403, "Preview asset is outside the selected folder");
    };
    within(base);
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url.trim())) throw new HttpError(403, "Remote preview assets are disabled");
    let decoded: string;
    try { decoded = decodeURIComponent(url.trim().split(/[?#]/, 1)[0]!); }
    catch { throw new HttpError(400, "Invalid asset URL"); }
    if (!decoded || decoded.includes("\0")) throw new HttpError(400, "Invalid asset URL");
    const path = await this.resolve(resolve(decoded.startsWith("/") ? root : dirname(base), decoded.startsWith("/") ? `.${decoded}` : decoded));
    within(path);
    const types: Record<string, string> = { ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
      ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
      ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf" };
    if (interactive) {
      if (relative(root, path).split(sep).some(part => part.startsWith("."))) throw new HttpError(403, "Hidden preview asset");
      Object.assign(types, { ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
        ".csv": "text/csv", ".tsv": "text/tab-separated-values", ".geojson": "application/geo+json" });
    }
    const mime = types[extname(path).toLowerCase()];
    if (!mime) throw new HttpError(403, interactive ? "Unsupported interactive preview asset" : "This file type is not a static preview asset");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      const limit = 512 * 1024;
      if (!info.isFile() || info.size > limit) throw new HttpError(400, "Preview assets must be regular files no larger than 512 KiB");
      if (platform() === "linux") within(await this.resolve(await realpath(`/proc/self/fd/${file.fd}`)));
      const buffer = Buffer.alloc(Math.min(info.size + 1, limit + 1));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > limit) throw new HttpError(400, "Preview asset grew beyond the size limit");
      const data = { path, mime, size: bytesRead, data: buffer.subarray(0, bytesRead).toString("base64") };
      return { operation: "asset", ...data };
    } finally { await file.close(); }
  }

  async uploadChunk(query: UploadQuery): Promise<UploadReply> {
    if (this.closed) throw new HttpError(409, "Machine workspace is stopping");
    if (query.size > FILE_UPLOAD_MAX_BYTES) throw new HttpError(400, "File exceeds the 100 MiB upload limit");
    const segments = parseUploadSegments(query.relativePath);
    const bytes = query.data ? Buffer.from(query.data, "base64") : Buffer.alloc(0);
    if (bytes.length > FILE_SERVE_CHUNK_BYTES || bytes.toString("base64") !== query.data) {
      throw new HttpError(400, "Invalid upload chunk");
    }
    if (query.offset + bytes.length > query.size || (query.final ? query.offset + bytes.length !== query.size : bytes.length === 0)) {
      throw new HttpError(400, "Invalid upload chunk offset or size");
    }
    const overwrite = Boolean(query.overwrite);
    let upload = this.uploads.get(query.id);
    if (query.offset === 0) {
      if (upload) throw new HttpError(409, "Upload ID is already active");
      if (this.uploads.size >= MAX_ACTIVE_UPLOADS) throw new HttpError(429, "Too many active file uploads. Wait and retry.");
      const targetDir = await this.resolve(query.directory);
      if (!(await stat(targetDir)).isDirectory()) throw new HttpError(400, "Choose a directory");
      const parentDir = await this.ensureUploadParent(targetDir, segments.slice(0, -1));
      const name = segments.at(-1)!;
      const finalPath = join(parentDir, name);
      await checkUploadDestination(finalPath, name, overwrite);
      const tempPath = join(parentDir, `.abr-upload-${query.id}.tmp`);
      const handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666);
      upload = { id: query.id, directory: targetDir, parentDir, relativePath: query.relativePath, tempPath, finalPath,
        size: query.size, written: 0, overwrite, handle, lastActivity: Date.now() };
      this.uploads.set(query.id, upload);
    } else {
      if (!upload) throw new HttpError(409, "Upload session expired or was cancelled");
      const targetDir = await this.resolve(query.directory);
      if (upload.directory !== targetDir || upload.relativePath !== query.relativePath ||
          upload.size !== query.size || upload.written !== query.offset || upload.overwrite !== overwrite) {
        throw new HttpError(409, "Upload chunk does not match the active transfer");
      }
      upload.lastActivity = Date.now();
    }
    try {
      if (bytes.length) await upload.handle.write(bytes, 0, bytes.length, query.offset);
      upload.written += bytes.length;
      if (!query.final) {
        return { operation: "file-upload-chunk", id: upload.id, path: upload.finalPath, written: upload.written, completed: false, size: upload.size };
      }
      this.uploads.delete(upload.id);
      await upload.handle.close();
      if (this.closed) { await unlink(upload.tempPath).catch(() => {}); throw new HttpError(409, "Machine workspace is stopping"); }
      await commitUpload(upload.tempPath, upload.finalPath, segments.at(-1)!, upload.overwrite);
      this.invalidateDirectoryCache(upload.directory, upload.parentDir);
      return { operation: "file-upload-chunk", id: upload.id, path: upload.finalPath, written: upload.written, completed: true, size: upload.size };
    } catch (error) {
      await this.discardUpload(upload);
      if (error instanceof HttpError) throw error;
      const code = error instanceof Error && "code" in error ? error.code : "";
      if (code === "ENOSPC") throw new HttpError(409, "Not enough disk space on the target machine");
      if (code === "EROFS") throw new HttpError(403, "Target directory is read-only");
      if (code === "EEXIST") throw new HttpError(409, `File already exists: ${segments.at(-1)!}`);
      throw error;
    }
  }
  async uploadAbort(id: string): Promise<Extract<WorkspaceReply, { operation: "file-upload-abort" }>> {
    await this.cleanupUpload(id);
    return { operation: "file-upload-abort", id };
  }
  private async ensureUploadParent(targetDir: string, nestedDirs: string[]): Promise<string> {
    let current = targetDir;
    const within = (value: string) => {
      const delta = relative(targetDir, value);
      if (delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) {
        throw new HttpError(403, "Upload target escapes the chosen folder");
      }
    };
    for (const segment of nestedDirs) {
      const next = join(current, segment);
      const info = await lstat(next).catch(() => undefined);
      if (info) {
        if (info.isSymbolicLink()) throw new HttpError(403, "Cannot upload through a symbolic link");
        if (!info.isDirectory()) throw new HttpError(409, `Cannot create folder "${segment}": a file already exists there`);
      } else {
        await mkdir(next);
      }
      const resolved = await realpath(next);
      within(resolved);
      current = resolved;
    }
    return current;
  }
  private invalidateDirectoryCache(targetDir: string, parentDir: string) {
    const affected = new Set<string>([targetDir, parentDir]);
    let walk = parentDir;
    while (walk !== targetDir && walk !== dirname(walk)) {
      walk = dirname(walk);
      affected.add(walk);
    }
    for (const key of [...this.cache.keys()]) {
      const [cachedPath] = JSON.parse(key) as [string];
      if (affected.has(cachedPath)) this.cache.delete(key);
    }
  }
  private async cleanupUpload(id: string) {
    const upload = this.uploads.get(id);
    if (!upload) return;
    await this.discardUpload(upload);
  }
  async createDirectory(query: Extract<WorkspaceQuery, { operation: "file-mkdir" }>): Promise<Extract<WorkspaceReply, { operation: "file-mkdir" }>> {
    if (this.closed) throw new HttpError(503, "Workspace is closing");
    const base = await this.resolve(query.directory);
    if (!(await stat(base)).isDirectory()) throw new HttpError(400, "Choose a directory");
    const segments = parseUploadSegments(query.name.trim());
    const parent = await this.ensureUploadParent(base, segments.slice(0, -1));
    const target = join(parent, segments.at(-1)!);
    try {
      await mkdir(target);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : "";
      if (code === "EEXIST") throw new HttpError(409, `Already exists: ${segments.at(-1)!}`);
      if (code === "EACCES" || code === "EPERM") throw new HttpError(403, "Permission denied creating folder");
      if (code === "EROFS") throw new HttpError(403, "Target directory is read-only");
      if (code === "ENOSPC") throw new HttpError(409, "Not enough disk space on the target machine");
      throw error;
    }
    this.invalidateDirectoryCache(base, parent);
    return { operation: "file-mkdir", path: target };
  }

  private async discardUpload(upload: ActiveUpload) {
    this.uploads.delete(upload.id);
    await upload.handle.close().catch(() => {});
    await unlink(upload.tempPath).catch(() => {});
  }

  close() {
    this.closed = true;
    clearInterval(this.uploadSweep);
    this.cache.clear();
    for (const id of [...this.uploads.keys()]) void this.cleanupUpload(id);
  }
}

function parseUploadSegments(relativePath: string): string[] {
  if (!relativePath || relativePath.includes("\\") || relativePath.includes("\0") || relativePath.startsWith("/") || relativePath.endsWith("/")) {
    throw new HttpError(400, "Invalid upload filename");
  }
  const segments = relativePath.split("/");
  if (segments.length > 32) throw new HttpError(400, "Folder nesting depth exceeds the limit");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[\u0000-\u001f\u007f]/u.test(segment) || Buffer.byteLength(segment) > 255) {
      throw new HttpError(400, "Invalid upload filename");
    }
  }
  return segments;
}

async function checkUploadDestination(finalPath: string, name: string, overwrite: boolean) {
  const info = await lstat(finalPath).catch(() => undefined);
  if (!info) return;
  if (info.isSymbolicLink()) throw new HttpError(403, `Cannot overwrite symbolic link: ${name}`);
  if (info.isDirectory()) throw new HttpError(409, `Cannot overwrite directory: ${name}`);
  if (!overwrite) throw new HttpError(409, `File already exists: ${name}`);
}

async function commitUpload(tempPath: string, finalPath: string, name: string, overwrite: boolean) {
  await checkUploadDestination(finalPath, name, overwrite);
  if (overwrite) {
    await rename(tempPath, finalPath);
    return;
  }
  try {
    await link(tempPath, finalPath);
    await unlink(tempPath).catch(() => {});
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : "";
    if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP") {
      await checkUploadDestination(finalPath, name, false);
      await rename(tempPath, finalPath);
      return;
    }
    throw error;
  }
}

function servedFileType(path: string) {
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json",
    ".map": "application/json", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon",
    ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".wasm": "application/wasm",
    ".pdf": "application/pdf", ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg",
  };
  return types[extname(path).toLowerCase()] ?? "application/octet-stream";
}
