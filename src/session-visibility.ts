import type { Session } from "./protocol.js";

type InventorySession = Pick<Session, "id" | "machineId" | "adapter" | "pid" | "cwd" | "connected" | "nativeDirectory" | "processState">;

const hostKey = (session: InventorySession) => JSON.stringify([session.machineId, session.pid, session.cwd]);

export function listedSessions<T extends InventorySession>(sessions: readonly T[]): T[] {
  const liveDirectories = new Set(sessions.filter(session =>
    session.adapter === "extension" && session.connected && session.pid && session.nativeDirectory === "present",
  ).map(hostKey));
  return sessions.filter(session => !(session.adapter === "extension" && !session.connected && session.pid &&
    (session.processState === "missing" || session.nativeDirectory === "missing" && liveDirectories.has(hostKey(session)))));
}

export function registeredProcessState(pid: number, probe: (pid: number) => void = pid => { process.kill(pid, 0); }): "present" | "missing" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try { probe(pid); return "present"; }
  catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH" ? "missing" : "unknown"; }
}

export function directoryCheckCandidates(sessions: readonly Session[]): Session[] {
  const groups = new Map<string, Session[]>();
  for (const session of sessions) {
    if (session.adapter !== "extension" || !session.pid) continue;
    const key = hostKey(session);
    const group = groups.get(key) ?? [];
    group.push(session);
    groups.set(key, group);
  }
  return [...groups.values()].filter(group => group.length > 1 && group.some(session => session.connected)).flat();
}
