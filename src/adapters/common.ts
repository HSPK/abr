import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { sessionKey, type Session } from "../protocol.js";

export interface AdapterOptions {
  machineId: string;
  allowInput?: boolean;
}

export interface CommandOptions {
  timeout: number;
  maxBuffer: number;
  input?: string;
}

export type CommandRunner = (
  file: string, args: readonly string[], options: CommandOptions,
) => Promise<{ stdout: string; stderr: string }>;

export const limits = { timeout: 5000, maxBuffer: 2 * 1024 * 1024 };

export class AdapterUnavailableError extends Error {
  readonly code = "ADAPTER_UNAVAILABLE";
  constructor(adapter: string, detail: string) {
    super(`${adapter} adapter unavailable: ${detail}`);
    this.name = "AdapterUnavailableError";
  }
}

export function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

export const runCommand: CommandRunner = (file, args, options) => new Promise((resolve, reject) => {
  const child = execFile(file, [...args], {
    encoding: "utf8", timeout: options.timeout, maxBuffer: options.maxBuffer,
    shell: false, windowsHide: true, env: { ...process.env, LC_ALL: "C" },
  }, (error, stdout, stderr) => {
    if (error) {
      // execFile's default message contains the entire argv, which may contain private text.
      reject(Object.assign(new Error(`Command failed (${error.code ?? error.signal ?? "unknown"})`), {
        code: error.code, stderr,
      }));
    } else resolve({ stdout, stderr });
  });
  child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
    if (options.input !== undefined || error.code !== "EPIPE") reject(error);
  });
  child.stdin?.end(options.input);
});

export async function command(
  runner: CommandRunner, adapter: string, file: string, args: readonly string[], input?: string,
): Promise<string> {
  try {
    const result = await runner(file, args, { ...limits, ...(input === undefined ? {} : { input }) });
    if (Buffer.byteLength(result.stdout) > limits.maxBuffer) throw new Error(`${adapter} response exceeds buffer limit`);
    return result.stdout;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new AdapterUnavailableError(adapter, `executable '${file}' was not found; install it or add it to PATH`);
    }
    if (errorCode(error) === "EACCES") {
      throw new AdapterUnavailableError(adapter, `executable '${file}' is not executable by the current user`);
    }
    throw error;
  }
}

export function currentUid(): number {
  if (process.platform !== "linux" || !process.getuid) {
    throw new AdapterUnavailableError("process", "Linux /proc is required for current-user process and foreground verification");
  }
  return process.getuid();
}

export interface SocketIdentity { path: string; identity: string }
export type SocketInspector = (path: string) => Promise<SocketIdentity | undefined>;

export const inspectSocket: SocketInspector = async (path) => {
  try {
    const resolved = await realpath(path);
    const info = await stat(resolved);
    if (info.uid !== currentUid()) return undefined;
    if (!info.isSocket()) throw new Error("Terminal endpoint is not a Unix socket");
    return { path: resolved, identity: `${info.dev}:${info.ino}` };
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(String(errorCode(error)))) return undefined;
    throw error;
  }
};

export function generation(...identities: string[]): string {
  return createHash("sha256").update(JSON.stringify(identities)).digest("hex");
}

export function makeSession(
  options: AdapterOptions, adapter: Session["adapter"], nativeSessionId: string,
  identity: string, pid: number, cwd: string, terminal: boolean,
): Session {
  if (!options.machineId || options.machineId.length > 128 || nativeSessionId.length > 256) {
    throw new Error("Invalid adapter machine or native session identifier");
  }
  return {
    id: sessionKey(options.machineId, adapter, nativeSessionId),
    nativeSessionId, machineId: options.machineId, generation: identity,
    adapter, title: `Copilot (${adapter}, PID ${pid})`, cwd: cwd.slice(0, 4096), pid,
    capabilities: {
      read: terminal, prompt: terminal && options.allowInput === true,
      interrupt: terminal && options.allowInput === true, terminal,
    },
    activity: "unknown", connected: true, updatedAt: new Date().toISOString(),
  };
}

export function assertTarget(session: Session, known: Session | undefined): asserts known is Session {
  if (!known || !session.connected || session.id !== known.id || session.adapter !== known.adapter ||
      session.machineId !== known.machineId || session.nativeSessionId !== known.nativeSessionId ||
      session.generation !== known.generation || session.pid !== known.pid) {
    throw new Error("Stale or unknown adapter target; rediscover the Copilot session");
  }
}

export function assertInput(options: AdapterOptions, text?: string): void {
  if (options.allowInput !== true) throw new Error("Terminal input is disabled; explicitly enable allowInput to send or interrupt");
  if (text !== undefined && (!text.length || Buffer.byteLength(text) > 65536 ||
      /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text))) {
    throw new Error("Prompt must contain 1-65536 UTF-8 bytes, without terminal control characters (tabs and newlines are allowed)");
  }
}

export const terminalLimitations = [
  "Input is disabled by default. Foreground ownership and stable process identities are rechecked before writes, but a process can exit or change foreground between the final check and terminal delivery; terminal APIs cannot make that check and write atomic.",
  "Visible terminal snapshots are lossy TUI renderings, not lossless stdout or structured lifecycle events. Activity is unknown; inferred done states never mean successful completion.",
  "Process and foreground verification currently require Linux /proc. Detection is conservative and may omit unrecognized launchers or nested Copilot sessions.",
] as const;
