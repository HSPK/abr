import { currentModelName, sessionStatus, sourceLabels, type Session } from "../../domain/model.ts";

export function spaceSession(session: Session, machineName: string, machineConnected: boolean) {
  const status = sessionStatus(session);
  return {
    id: session.id, generation: session.generation, title: session.title || "Untitled session",
    source: sourceLabels[session.adapter], nativeId: session.nativeSessionId,
    cwd: session.cwd, projectAlias: session.projectAlias ?? "", machineId: session.machineId, machineName, machineConnected,
    model: currentModelName(session), status: status.label, statusTone: status.tone,
    connected: session.connected, spaceTools: Boolean(session.capabilities.spaceTools && session.capabilities.prompt),
    focusTools: Boolean(session.capabilities.focusTools && session.capabilities.prompt),
    activity: session.activity, updatedAt: session.updatedAt, historyUpdatedAt: session.historyUpdatedAt,
    starred: Boolean(session.starred), tags: session.tags ?? [],
  };
}
export type SpaceSession = ReturnType<typeof spaceSession>;

export const sessionToken = (s: SpaceSession) => JSON.stringify([s.id, s.generation]);
export const canReceiveContext = (s: SpaceSession) => s.connected && s.machineConnected && s.spaceTools && s.statusTone !== "restarting";

export function pickerOptions(sessions: readonly SpaceSession[], handoff: boolean) {
  const identity = (s: SpaceSession) => JSON.stringify([s.title, s.machineName, s.cwd, s.source]);
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const s of sessions) {
    const key = identity(s);
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return sessions.map(s => {
    const availability = !s.machineConnected ? "Machine offline" : !s.connected ? "Session offline" :
      handoff && !s.spaceTools ? "Space tools unavailable" : `Online · ${s.status}`;
    const source = duplicates.has(identity(s)) ? `${s.source}: ${s.nativeId}` : s.source;
    return { value: sessionToken(s), label: s.title, disabled: handoff && !canReceiveContext(s),
      detail: [availability, s.machineName, s.cwd || "No project path", source].join(" · ") };
  });
}
