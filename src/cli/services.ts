import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

export type ServiceName = "daemon" | "server";
export type ServiceOperation = "start" | "stop" | "restart" | "status";
type Runner = (args: string[]) => Promise<string>;
const execute = promisify(execFile);

async function systemctl(args: string[]): Promise<string> {
  if (process.platform !== "linux") throw new Error("Service management requires Linux systemd. Use `erga server run` or `erga daemon run` for foreground operation.");
  try {
    return (await execute("systemctl", ["--user", "--no-pager", ...args], { timeout: 15000, maxBuffer: 65536 })).stdout;
  } catch (error) {
    if (error && typeof error === "object" && "stdout" in error && typeof error.stdout === "string" &&
        args[0] === "show" && error.stdout.includes("LoadState=not-found")) return error.stdout;
    const detail = error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : "";
    throw new Error(`systemctl --user failed${detail ? `: ${detail}` : ". Check that a user systemd manager is available."}`, { cause: error });
  }
}

async function unitProperties(unit: string, run: Runner) {
  const output = await run(["show", unit, "--property=Id,Transient,LoadState,ActiveState,SubState,MainPID,Result,UnitFileState,FragmentPath"]);
  const fields = Object.fromEntries(output.trim().split("\n").filter(Boolean).map(line => {
    const separator = line.indexOf("=");
    if (separator < 1) throw new Error("Invalid systemd status response");
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
  if (!fields.LoadState || !fields.ActiveState) throw new Error("Incomplete systemd status response");
  const pid = Number(fields.MainPID ?? (fields.LoadState === "not-found" ? "0" : "NaN"));
  if (!Number.isSafeInteger(pid) || pid < 0) throw new Error("Invalid systemd process identity");
  return { fields, pid };
}

export async function owningService(cgroup: string, pid: number, run: Runner = systemctl) {
  // Use the process's own unified or legacy systemd hierarchy, never a peer-supplied unit name.
  const unit = /^(?:0:|\d+:name=systemd):.*\/([A-Za-z0-9_:.-]+(?:@[A-Za-z0-9_:.-]+)?\.service)$/m.exec(cgroup)?.[1];
  if (!unit || unit.startsWith("-") || pid <= 0) return;
  const { fields, pid: main } = await unitProperties(unit, run);
  if (fields.Id === unit && fields.LoadState === "loaded" && fields.ActiveState === "active" &&
      fields.Transient === "no" && main === pid) return unit;
}

async function unitStatus(unit: string, run: Runner) {
  const { fields, pid } = await unitProperties(unit, run);
  return {
    unit, installed: fields.LoadState !== "not-found", loadState: fields.LoadState,
    state: fields.ActiveState, substate: fields.SubState, pid,
    result: fields.Result || null, enabled: fields.UnitFileState || null, path: fields.FragmentPath || null,
  };
}

export async function serviceStatus(name: ServiceName, run: Runner = systemctl) {
  const current = await unitStatus(`erga-${name}.service`, run);
  if (current.installed) return current;
  const legacy = await unitStatus(`abr-${name}.service`, run);
  return legacy.installed ? legacy : current;
}

export async function manageService(name: ServiceName, operation: ServiceOperation, run: Runner = systemctl) {
  const before = await serviceStatus(name, run);
  if (operation === "status") return before;
  if (!before.installed) throw new Error(`${before.unit} is not installed. Install this systemd user unit first, or use \`erga ${name} run\` in the foreground.`);
  await run([operation, before.unit]);
  if (operation !== "stop") await delay(250);
  const after = await unitStatus(before.unit, run);
  if (operation === "stop" ? after.state !== "inactive" : after.state !== "active" || after.pid <= 0) {
    throw new Error(`${before.unit}: ${after.state}/${after.substate} (${after.result ?? "no result"}). Inspect \`journalctl --user -u ${before.unit}\`.`);
  }
  return after;
}
