import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const execute = promisify(execFile);
const started = z.object({
  status: z.enum(["started", "alreadyRunning"]),
  socketPath: z.string().refine(isAbsolute),
});

export async function ensureCodexServer(): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(ERGA_|ABR_|COPILOT_|INVOCATION_ID$|NOTIFY_SOCKET$|WATCHDOG_|LISTEN_)/.test(key)));
  env.PATH = [...new Set([...(env.PATH ?? "").split(delimiter).filter(isAbsolute), dirname(process.execPath),
    join(homedir(), ".local", "bin")])].join(delimiter);
  const args = ["app-server", "daemon", "start"];
  // The official daemon owns its lifetime. Keep it out of erga's service group.
  const scope = process.platform === "linux" && process.env.INVOCATION_ID;
  const result = await execute(scope ? "systemd-run" : "codex", scope
    ? ["--user", "--scope", "--quiet", "--collect", "--no-ask-password", "--expand-environment=no", "--", "codex", ...args]
    : args, { env, cwd: homedir(), timeout: 15000, maxBuffer: 65536 });
  return started.parse(JSON.parse(result.stdout)).socketPath;
}
