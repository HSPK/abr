import type { Session } from "../protocol.js";

export function isNativeAdapter(adapter: Session["adapter"] | undefined) {
  return adapter === "extension" || adapter === "claude" || adapter === "codex";
}

type InventorySession = Pick<Session, "id" | "machineId" | "adapter" | "pid" | "cwd" | "connected" | "nativeDirectory" | "processState">;

export function isListedSession(session: InventorySession) {
  return !(session.adapter === "extension" && !session.connected &&
    (session.nativeDirectory === "missing" || session.pid && session.processState === "missing"));
}

export function listedSessions<T extends InventorySession>(sessions: readonly T[]): T[] {
  return sessions.filter(isListedSession);
}

export function registeredProcessState(pid: number, probe: (pid: number) => void = pid => { process.kill(pid, 0); }): "present" | "missing" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try { probe(pid); return "present"; }
  catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH" ? "missing" : "unknown"; }
}
