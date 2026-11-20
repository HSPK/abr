import { currentModelName, groupSessionProjects, sessionStatus, type Session } from "../../domain/model.ts";

export interface BoardSession {
  id: string;
  generation: string;
  adapter: Session["adapter"];
  title: string;
  cwd: string;
  machineId: string;
  machineName: string;
  projectAlias?: string;
  model: string;
  status: string;
  statusTone: string;
  connected: boolean;
  machineConnected: boolean;
  readable: boolean;
  starred: boolean;
  responseId?: string;
  completed?: boolean;
  activity: Session["activity"];
}

export function boardSession(session: Session, machineName: string, machineConnected: boolean): BoardSession {
  const status = sessionStatus(session);
  return {
    id: session.id, generation: session.generation, adapter: session.adapter,
    title: session.title || session.nativeSessionId, cwd: session.cwd,
    machineId: session.machineId, machineName, projectAlias: session.projectAlias,
    model: currentModelName(session), status: status.label, statusTone: status.tone,
    connected: session.connected, machineConnected, readable: session.capabilities.read, starred: Boolean(session.starred),
    responseId: session.lastResponse?.id, completed: session.lastResponse?.completed, activity: session.activity,
  };
}

export function boardGroups(sessions: readonly BoardSession[]) {
  const groups = [...groupSessionProjects(sessions).values()];
  for (const group of groups) group.sessions.sort((a, b) => a.id.localeCompare(b.id));
  return groups.sort((a, b) => (a.machine ?? "").localeCompare(b.machine ?? "") ||
    a.machineId.localeCompare(b.machineId) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export function previewKey(session: BoardSession) {
  return JSON.stringify([session.id, session.generation, session.responseId, session.completed, session.activity, session.connected, session.machineConnected]);
}
