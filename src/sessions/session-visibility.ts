import type { Session } from "../protocol.js";

type InventorySession = Pick<Session, "id" | "machineId" | "adapter" | "pid" | "cwd" | "connected" | "nativeDirectory" | "processState">;

export function listedSessions<T extends InventorySession>(sessions: readonly T[]): T[] {
  return sessions.filter(session => !(session.adapter === "extension" && !session.connected &&
    (session.nativeDirectory === "missing" || session.pid && session.processState === "missing")));
}

export function registeredProcessState(pid: number, probe: (pid: number) => void = pid => { process.kill(pid, 0); }): "present" | "missing" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try { probe(pid); return "present"; }
  catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH" ? "missing" : "unknown"; }
}
