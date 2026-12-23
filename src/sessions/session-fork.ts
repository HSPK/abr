import { spawn } from "node:child_process";
import { z } from "zod";
import { HttpError } from "../shared/service.js";
import { nativeSessionProtocolSchema } from "../protocol/native-session-protocol.js";

const forkResult = z.object({ sessionId: z.string().uuid() });

export async function forkNativeSession(executable: string, sessionId: string, cwd: string, env: NodeJS.ProcessEnv,
  timeoutMs = 20000): Promise<string> {
  if (!forkResult.safeParse({ sessionId }).success) throw new HttpError(409, "This source does not have a native Copilot session UUID.");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--headless", "--stdio", "--no-auto-update", "--no-auto-login"], {
      cwd, env, stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = Buffer.alloc(0), received = 0, expected = 1, result: string | undefined, failure: Error | undefined, finished = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timeout = setTimeout(() => finish(new HttpError(504, "Fork was not confirmed. Check saved Copilot sessions before trying again; no automatic retry.")), timeoutMs);
    function finish(error?: Error) {
      if (finished) return;
      finished = true; failure = error;
      clearTimeout(timeout);
      child.stdin.end();
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
      killTimer.unref();
    }
    function send(method: string, params: object) {
      const body = JSON.stringify({ jsonrpc: "2.0", id: expected, method, params });
      child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    }
    child.stderr.resume();
    child.stdin.on("error", () => finish(new HttpError(502, "Native fork connection closed; no automatic retry.")));
    child.once("error", () => finish(new HttpError(502, "Could not start Copilot's native fork service.")));
    child.once("close", () => {
      clearTimeout(timeout); clearTimeout(killTimer);
      if (failure) reject(failure);
      else if (result) resolve(result);
      else reject(new HttpError(502, "Native fork service stopped without a confirmed result; no automatic retry."));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (finished) return;
      received += chunk.length;
      if (received > 128 * 1024) { finish(new HttpError(502, "Native fork response exceeded its limit.")); return; }
      buffer = Buffer.concat([buffer, chunk]);
      try {
        while (!finished) {
          const end = buffer.indexOf("\r\n\r\n");
          if (end < 0) { if (buffer.length > 8192) throw new Error("Invalid header"); return; }
          const length = /^Content-Length: (\d+)$/im.exec(buffer.subarray(0, end).toString("ascii"))?.[1];
          const size = Number(length);
          if (!length || !Number.isSafeInteger(size) || size < 1 || size > 65536) throw new Error("Invalid frame");
          if (buffer.length < end + 4 + size) return;
          const frame: unknown = JSON.parse(buffer.subarray(end + 4, end + 4 + size).toString("utf8"));
          buffer = buffer.subarray(end + 4 + size);
          if (!frame || typeof frame !== "object" || !("jsonrpc" in frame) || frame.jsonrpc !== "2.0") throw new Error("Invalid response");
          if (!("id" in frame)) continue;
          if (frame.id !== expected) throw new Error("Unexpected response");
          if ("error" in frame) {
            finish(new HttpError(409, "Copilot could not fork this saved session. Check its history and CLI version locally; no automatic retry."));
            return;
          }
          if (!("result" in frame)) throw new Error("Missing result");
          if (expected === 1) {
            if (!nativeSessionProtocolSchema.safeParse(frame.result).success) {
              finish(new HttpError(409, "This version of erga cannot use the Copilot runtime's native protocol. Update erga on the owning machine. No fork was requested.")); return;
            }
            expected = 2;
            send("sessions.fork", { sessionId });
          } else {
            const parsed = forkResult.parse(frame.result);
            if (parsed.sessionId.toLowerCase() === sessionId.toLowerCase()) throw new Error("Fork returned the source");
            result = parsed.sessionId.toLowerCase();
            finish();
          }
        }
      } catch { finish(new HttpError(502, "Invalid native fork response; no automatic retry.")); }
    });
    send("ping", {});
  });
}
