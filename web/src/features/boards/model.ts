import { currentModelName, groupSessionProjects, sessionStatus, type Session } from "../../domain/model.ts";
import { boardStates, boardStateLabels, boardGroupCollapsed, defaultBoardPreferences, type BoardPreferences, type BoardState } from "./preferences.ts";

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
  updatedAt: string;
  tags: string[];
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
    updatedAt: session.updatedAt, tags: session.tags ?? [],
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

export function boardState(session: BoardSession): BoardState {
  if (!session.connected || !session.machineConnected) return "offline";
  if (session.statusTone === "warn") return "attention";
  if (session.statusTone === "unread") return "unread";
  if (session.activity === "running") return "running";
  if (session.activity === "waiting") return "waiting";
  return "idle";
}

export function filterBoardSessions(sessions: readonly BoardSession[], preferences: BoardPreferences) {
  const words = preferences.query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return sessions.filter(session => (!preferences.starredOnly || session.starred) &&
    (preferences.status === "all" || boardState(session) === preferences.status) &&
    (!words.length || words.every(word => [session.title, session.cwd, session.projectAlias, session.machineName,
      session.model, ...session.tags].join("\n").toLocaleLowerCase().includes(word))));
}

export function sortBoardSessions(sessions: readonly BoardSession[], preferences: BoardPreferences) {
  const rank = new Map(preferences.order.map((id, index) => [id, index]));
  const direction = preferences.direction === "asc" ? 1 : -1;
  return [...sessions].sort((a, b) => {
    let order = 0;
    if (preferences.sort === "manual") order = (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity);
    if (preferences.sort === "starred") order = Number(b.starred) - Number(a.starred);
    if (preferences.sort === "updated") order = direction * a.updatedAt.localeCompare(b.updatedAt);
    if (preferences.sort === "name") order = direction * a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" });
    return order || a.id.localeCompare(b.id);
  });
}

export interface BoardLane { id: string; label: string; state?: BoardState; sessions: BoardSession[] }
export interface BoardSection { id: string; label: string; machine?: string; path: string; count: number; lanes: BoardLane[] }

export function boardSections(sessions: readonly BoardSession[], preferences = defaultBoardPreferences()): BoardSection[] {
  const filtered = filterBoardSessions(sessions, preferences);
  const groups = preferences.grouping === "project" ? boardGroups(filtered)
    : preferences.grouping === "machine" ? [...new Set(filtered.map(session => session.machineId))].sort().map(id => ({
      id: `machine:${id}`, label: filtered.find(session => session.machineId === id)!.machineName, path: "", machine: undefined,
      sessions: filtered.filter(session => session.machineId === id),
    })) : [{ id: "all", label: "All sessions", path: "", machine: undefined, sessions: filtered }];
  const statusGroups = preferences.statusGroups || preferences.layout === "columns";
  return groups.filter(group => group.sessions.length).map(group => {
    if (boardGroupCollapsed(preferences, group.id)) return {
      id: group.id, label: group.label, machine: group.machine, path: group.path, count: group.sessions.length, lanes: [],
    };
    const ordered = sortBoardSessions(group.sessions, preferences);
    return { id: group.id, label: group.label, machine: group.machine, path: group.path, count: ordered.length,
      lanes: statusGroups ? boardStates.map(state => ({
        id: JSON.stringify([group.id, state]), state, label: boardStateLabels[state],
        sessions: ordered.filter(session => boardState(session) === state),
      })).filter(lane => preferences.showEmptyGroups || lane.sessions.length) : [{ id: JSON.stringify([group.id, "all"]), label: "Sessions", sessions: ordered }] };
  });
}
