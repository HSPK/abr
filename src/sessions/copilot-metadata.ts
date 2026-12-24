import { spawn } from "node:child_process";
import { z } from "zod";
import { HttpError } from "../shared/service.js";
import { nativeSessionProtocolSchema } from "../protocol/native-session-protocol.js";

const MAX_FRAME = 2 * 1024 * 1024;
const response = z.object({ jsonrpc: z.literal("2.0"), id: z.number().optional(), result: z.unknown(), error: z.unknown().optional() });
type ReadMethod = "ping" | "sessions.list" | "session.getMetadata" | "sessions.checkInUse" | "auth.getStatus" | "account.getAllUsers";
type Read = (method: ReadMethod, params?: object) => Promise<unknown>;

// One short-lived, read-only native client. Never request a session or forward raw RPC errors.
export async function readCopilotMetadata<T>(options: {
  executable: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; useLoggedInUser?: boolean;
}, read: (call: Read) => Promise<T>): Promise<T> {
  const args = ["--headless", "--stdio", "--no-auto-update"];
  if (!options.useLoggedInUser) args.push("--no-auto-login");
  const child = spawn(options.executable, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  let buffer = Buffer.alloc(0), received = 0, id = 0;
  let pending: { resolve(result: unknown): void; reject(error: Error): void } | undefined;
  let failure: Error | undefined;
  const fail = (message: string) => {
    failure ??= new HttpError(502, message);
    pending?.reject(failure);
    pending = undefined;
  };
  const stopped = () => fail("Copilot stopped before metadata was available.");
  child.on("error", stopped);
  child.once("close", stopped);
  child.stdin.on("error", stopped);
  child.stdout.on("error", stopped);
  const timer = setTimeout(() => fail("Copilot metadata timed out. No session was opened."), options.timeoutMs);
  const call: Read = (method, params = {}) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    pending = { resolve, reject };
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params });
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
  child.stdout.on("data", (chunk: Buffer) => {
    if (failure) return;
    received += chunk.length;
    if (received > MAX_FRAME + 128 * 1024) return fail("Copilot metadata exceeded its size limit.");
    buffer = Buffer.concat([buffer, chunk]);
    try {
      while (buffer.length) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) { if (buffer.length > 8192) throw new Error(); return; }
        const size = Number(/^Content-Length: (\d+)$/im.exec(buffer.subarray(0, end).toString("ascii"))?.[1]);
        if (!Number.isSafeInteger(size) || size < 1 || size > MAX_FRAME) throw new Error();
        if (buffer.length < end + 4 + size) return;
        const frame = response.parse(JSON.parse(buffer.subarray(end + 4, end + 4 + size).toString("utf8")));
        buffer = buffer.subarray(end + 4 + size);
        if (frame.id === undefined) continue;
        if (!pending || frame.id !== id) throw new Error();
        if (frame.error) pending.reject(new HttpError(409, "Copilot could not read metadata. Check the owning machine's CLI version."));
        else pending.resolve(frame.result);
        pending = undefined;
      }
    } catch { fail("Invalid Copilot metadata response."); }
  });
  try {
    nativeSessionProtocolSchema.parse(await call("ping"));
    return await read(call);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "Invalid Copilot metadata response.");
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 1500);
    await closed;
    clearTimeout(kill);
  }
}
