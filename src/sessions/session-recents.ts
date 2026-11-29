import { spawn } from "node:child_process";
import { z } from "zod";
import { HttpError } from "../shared/service.js";
import { recentSessionSchema, type RecentSession } from "../protocol/machine-workspace-protocol.js";
import { nativeSessionProtocolSchema } from "../protocol/native-session-protocol.js";

const LIMIT = 100;
const MAX_FRAME = 2 * 1024 * 1024;
const metadata = z.object({
  sessionId: z.string().uuid(), modifiedTime: z.string().datetime(), isRemote: z.literal(false),
  name: z.string().optional(), summary: z.string().optional(), isDetached: z.boolean().optional(),
  context: z.object({ cwd: z.string() }).optional(),
});
type RecentResult = { sessions: RecentSession[]; truncated: boolean };

// Native metadata RPCs only; never resume a session or fetch its events.
export function readNativeSessions(executable: string, cwd: string, env: NodeJS.ProcessEnv,
  sessionId?: string, timeoutMs = 15000): Promise<RecentResult> {
  if (sessionId !== undefined && !z.string().uuid().safeParse(sessionId).success) {
    return Promise.reject(new HttpError(400, "Invalid native session ID"));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--headless", "--stdio", "--no-auto-update", "--no-auto-login"], {
      cwd, env, stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = Buffer.alloc(0), received = 0, expected = 1, finished = false;
    let result: RecentResult | undefined, failure: Error | undefined, killTimer: NodeJS.Timeout | undefined;
    const timeout = setTimeout(() => finish(new HttpError(502, "Copilot session metadata timed out. No session was opened.")), timeoutMs);
    function finish(error?: Error) {
      if (finished) return;
      finished = true; failure = error;
      clearTimeout(timeout);
      child.stdin.end(); child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
      killTimer.unref();
    }
    function send(method: string, params: object) {
      const body = JSON.stringify({ jsonrpc: "2.0", id: expected, method, params });
      child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    }
    child.stderr.resume();
    child.stdin.on("error", () => finish(new HttpError(502, "Copilot session metadata connection closed.")));
    child.once("error", () => finish(new HttpError(502, "Could not start Copilot's session metadata service.")));
    child.once("close", () => {
      clearTimeout(timeout); clearTimeout(killTimer);
      if (failure) reject(failure);
      else if (finished && result) resolve(result);
      else reject(new HttpError(502, "Copilot stopped before session metadata was available."));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (finished) return;
      received += chunk.length;
      if (received > MAX_FRAME + 128 * 1024) { finish(new HttpError(502, "Copilot session metadata exceeded its size limit.")); return; }
      buffer = Buffer.concat([buffer, chunk]);
      try {
        while (!finished) {
          const end = buffer.indexOf("\r\n\r\n");
          if (end < 0) { if (buffer.length > 8192) throw new Error("Invalid header"); return; }
          const length = /^Content-Length: (\d+)$/im.exec(buffer.subarray(0, end).toString("ascii"))?.[1];
          const size = Number(length);
          if (!length || !Number.isSafeInteger(size) || size < 1 || size > MAX_FRAME) throw new Error("Invalid frame");
          if (buffer.length < end + 4 + size) return;
          const frame = z.object({ jsonrpc: z.literal("2.0"), id: z.number().optional(), result: z.unknown(), error: z.unknown().optional() })
            .parse(JSON.parse(buffer.subarray(end + 4, end + 4 + size).toString("utf8")));
          buffer = buffer.subarray(end + 4 + size);
          if (frame.id === undefined) continue;
          if (frame.id !== expected) throw new Error("Unexpected response");
          if (frame.error) {
            finish(new HttpError(409, "Copilot could not read saved sessions. Check the owning machine's CLI version and session history.")); return;
          }
          if (expected === 1) {
            nativeSessionProtocolSchema.parse(frame.result);
            expected = 2;
            send(sessionId ? "session.getMetadata" : "sessions.list", sessionId
              ? { sessionId } : { source: "local", metadataLimit: LIMIT, includeDetached: false });
          } else if (expected === 2) {
            const entries = sessionId
              ? [z.object({ session: z.unknown().optional() }).parse(frame.result).session].filter(Boolean)
              : z.object({ sessions: z.array(z.unknown()).max(10000) }).parse(frame.result).sessions;
            const sessions: RecentSession[] = [], seen = new Set<string>();
            for (const entry of entries.slice(0, LIMIT)) {
              const parsed = metadata.safeParse(entry);
              if (!parsed.success || parsed.data.isDetached) continue;
              const item = parsed.data, nativeSessionId = item.sessionId.toLowerCase();
              if (sessionId && nativeSessionId !== sessionId.toLowerCase()) throw new Error("Metadata target mismatch");
              if (seen.has(nativeSessionId)) continue;
              seen.add(nativeSessionId);
              sessions.push(recentSessionSchema.parse({
                nativeSessionId, title: (item.name || item.summary || "Untitled session").slice(0, 256),
                cwd: item.context?.cwd, modifiedAt: item.modifiedTime, inUse: false,
              }));
            }
            result = { sessions, truncated: entries.length > LIMIT };
            if (!sessions.length) { finish(); return; }
            expected = 3;
            send("sessions.checkInUse", { sessionIds: sessions.map(item => item.nativeSessionId) });
          } else {
            const inUse = new Set(z.object({ inUse: z.array(z.string().uuid()).max(LIMIT) }).parse(frame.result).inUse.map(id => id.toLowerCase()));
            for (const item of result!.sessions) item.inUse = inUse.has(item.nativeSessionId);
            finish();
          }
        }
      } catch { finish(new HttpError(502, "Invalid Copilot session metadata response.")); }
    });
    send("ping", {});
  });
}
