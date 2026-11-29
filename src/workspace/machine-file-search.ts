import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { relative, resolve, isAbsolute, sep } from "node:path";
import { stat } from "node:fs/promises";
import { HttpError } from "../shared/service.js";
import type { WorkspaceQuery, WorkspaceReply } from "../protocol/machine-workspace-protocol.js";

type Query = Extract<WorkspaceQuery, { operation: "search" }>;
type Reply = Extract<WorkspaceReply, { operation: "search" }>;
export class MachineFileSearch {
  private readonly claimed = new Map<string, boolean>();
  private active: { id: string; child?: ChildProcess } | undefined;
  private closed = false;
  static async available() {
    try { await promisify(execFile)("rg", ["--version"], { timeout: 2000, maxBuffer: 4096 }); return true; }
    catch { return false; }
  }
  constructor(private readonly target: (path?: string) => Promise<string>) {}
  private remember(id: string, cancelled: boolean) {
    this.claimed.delete(id);
    if (this.claimed.size >= 4096) {
      for (const previous of this.claimed.keys()) {
        if (previous !== this.active?.id) { this.claimed.delete(previous); break; }
      }
    }
    this.claimed.set(id, cancelled);
  }
  cancel(id: string) {
    this.remember(id, true);
    if (this.active?.id === id) this.active.child?.kill("SIGTERM");
    return { operation: "search-cancel" as const, id };
  }
  async run(query: Query): Promise<Reply> {
    if (this.closed) throw new HttpError(409, "Machine workspace is stopping");
    if (this.claimed.get(query.id) === true) return { operation: "search", id: query.id, path: query.path ?? "", matches: [], cancelled: true, truncated: false };
    if (this.claimed.has(query.id)) throw new HttpError(409, "Search ID was already used");
    if (this.active) throw new HttpError(429, "Another file search is still finishing");
    const active: { id: string; child?: ChildProcess } = this.active = { id: query.id };
    this.remember(query.id, false);
    const expires = Date.now() + 8000;
    try {
      const path = await this.target(query.path);
      if (!(await stat(path)).isDirectory()) throw new HttpError(400, "Choose a directory to search");
      if (this.claimed.get(query.id) || this.closed) return { operation: "search", id: query.id, path, matches: [], cancelled: true, truncated: false };
      if (Date.now() >= expires) return { operation: "search", id: query.id, path, matches: [], cancelled: false, truncated: true, notice: "Search timed out before it could start." };
      return await new Promise<Reply>((resolveReply, reject) => {
        const args = ["--json", "--no-config", "--no-require-git", "--threads=1", "--max-filesize=2M", "--glob=!.git", "--no-follow", "--file=-"];
        if (!query.regex) args.push("--fixed-strings");
        if (!query.caseSensitive) args.push("--ignore-case");
        if (query.hidden) args.push("--hidden");
        if (query.glob?.trim()) args.push(`--glob=${query.glob.trim()}`);
        args.push("--", ".");
        const child = spawn("rg", args, { cwd: path, stdio: ["pipe", "pipe", "pipe"], shell: false });
        active.child = child;
        const matches: Reply["matches"] = [];
        let buffer: Buffer = Buffer.alloc(0);
        let skipping = false, truncated = false, notice = "", bytes = 0, stderr = "", settled = false;
        const stop = (reason: string) => { truncated = true; notice ||= reason; child.kill("SIGTERM"); };
        const timer = setTimeout(() => stop("Search stopped after 8 seconds."), Math.max(1, expires - Date.now()));
        const parse = (line: Buffer) => {
          if (truncated || this.claimed.get(query.id)) return;
          try {
            const value = JSON.parse(line.toString("utf8")) as { type?: string; data?: {
              path?: { text?: string }; lines?: { text?: string }; line_number?: number; submatches?: { start: number; end: number }[];
            } };
            if (value.type !== "match") return;
            const data = value.data, name = data?.path?.text, content = data?.lines?.text, match = data?.submatches?.[0];
            if (typeof name !== "string" || typeof content !== "string" || !match || !Number.isSafeInteger(data?.line_number)) {
              notice ||= "Some non-text search results were omitted."; return;
            }
            const filename = resolve(path, name), delta = relative(path, filename);
            if (delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) return;
            const source = Buffer.from(content);
            const column = source.subarray(0, match.start).toString("utf8").length;
            if (column > 60000) { notice ||= "Matches beyond the long-line preview limit were omitted."; return; }
            const length = source.subarray(match.start, match.end).toString("utf8").length;
            const start = Math.max(0, column - 80);
            const preview = content.replace(/\r?\n$/, "").slice(start, start + 512);
            const entry = { path: filename, line: data!.line_number!, column: column + 1, preview,
              matchStart: Math.min(preview.length, column - start), matchEnd: Math.min(preview.length, column - start + length) };
            const cost = Buffer.byteLength(JSON.stringify(entry));
            if (bytes + cost > 384 * 1024) { stop("Search results reached the transfer limit."); return; }
            bytes += cost; matches.push(entry);
            if (matches.length >= 200) stop("Showing the first 200 matching lines.");
          } catch { stop("Search returned an unreadable record."); }
        };
        child.stdout.on("data", (chunk: Buffer) => {
          let offset = 0;
          while (offset < chunk.length && !truncated) {
            const end = chunk.indexOf(10, offset);
            const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
            if (!skipping && buffer.length + part.length <= 128 * 1024) buffer = buffer.length ? Buffer.concat([buffer, part]) : part;
            else { skipping = true; buffer = Buffer.alloc(0); notice ||= "Very long matching lines were omitted."; }
            if (end < 0) break;
            if (!skipping && buffer.length) parse(buffer);
            buffer = Buffer.alloc(0); skipping = false; offset = end + 1;
          }
        });
        child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 2048) stderr += chunk.toString("utf8").slice(0, 2048 - stderr.length); });
        const finish = (error?: Error, code?: number | null) => {
          if (settled) return;
          settled = true; clearTimeout(timer);
          const cancelled = this.claimed.get(query.id) === true || this.closed;
          if (error) reject(new HttpError(502, "ripgrep is unavailable on this machine"));
          else if (!cancelled && !truncated && code !== 0 && code !== 1) reject(new HttpError(400, stderr.trim().slice(0, 1024) || "Invalid file search"));
          else resolveReply({ operation: "search", id: query.id, path, matches, cancelled, truncated, ...(notice ? { notice } : {}) });
        };
        child.on("error", error => finish(error));
        child.on("close", code => finish(undefined, code));
        child.stdin.on("error", () => {});
        child.stdin.end(query.query + "\n");
      });
    } finally { this.active = undefined; }
  }
  close() { this.closed = true; if (this.active) this.cancel(this.active.id); }
}
