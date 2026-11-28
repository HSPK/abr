import { compareNames, currentModelName, groupSessionProjects, sessionStatus, type Session } from "../../domain/model.ts";
import { boardStates, boardStateLabels, boardGroupCollapsed, defaultBoardPreferences, type BoardPreferences, type BoardState } from "./preferences.ts";

export interface BoardSession {
  id: string;
  generation: string;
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
  starred: boolean;
  activity: Session["activity"];
  updatedAt: string;
  tags: string[];
}

export function boardSession(session: Session, machineName: string, machineConnected: boolean): BoardSession {
  const status = sessionStatus(session);
  return {
    id: session.id, generation: session.generation,
    title: session.title || session.nativeSessionId, cwd: session.cwd,
    machineId: session.machineId, machineName, projectAlias: session.projectAlias,
    model: currentModelName(session), status: status.label, statusTone: status.tone,
    connected: session.connected, machineConnected, starred: Boolean(session.starred), activity: session.activity,
    updatedAt: session.updatedAt, tags: session.tags ?? [],
  };
}

export function boardGroups(sessions: readonly BoardSession[]) {
  const groups = [...groupSessionProjects(sessions).values()];
  for (const group of groups) group.sessions.sort((a, b) => a.id.localeCompare(b.id));
  return groups.sort((a, b) => (a.machine ?? "").localeCompare(b.machine ?? "") ||
    a.machineId.localeCompare(b.machineId) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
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
  return sessions.filter(session => {
    if (preferences.starredOnly && !session.starred || preferences.status !== "all" && boardState(session) !== preferences.status) return false;
    if (!words.length) return true;
    const text = [session.title, session.cwd, session.projectAlias, session.machineName, session.model, ...session.tags].join("\n").toLocaleLowerCase();
    return words.every(word => text.includes(word));
  });
}

export interface BoardLane { id: string; label: string; state?: BoardState; sessions: BoardSession[] }
export interface BoardSection { id: string; label: string; machine?: string; path: string; count: number; lanes: BoardLane[] }

/** Partition machine groups once, retaining the first observed display name. */
function machineGroups(sessions: readonly BoardSession[]) {
  const groups = new Map<string, { id: string; label: string; path: string; machine: undefined; sessions: BoardSession[] }>();
  for (const session of sessions) {
    let group = groups.get(session.machineId);
    if (!group) {
      group = { id: `machine:${session.machineId}`, label: session.machineName, path: "", machine: undefined, sessions: [] };
      groups.set(session.machineId, group);
    }
    group.sessions.push(session);
  }
  return [...groups.keys()].sort().map(id => groups.get(id)!);
}

export function boardSections(sessions: readonly BoardSession[], preferences = defaultBoardPreferences()): BoardSection[] {
  const filtered = filterBoardSessions(sessions, preferences);
  const groups = preferences.grouping === "project" ? boardGroups(filtered)
    : preferences.grouping === "machine" ? machineGroups(filtered)
    : [{ id: "all", label: "All sessions", path: "", machine: undefined, sessions: filtered }];
  const statusGroups = preferences.statusGroups || preferences.layout === "columns";
  const direction = preferences.direction === "asc" ? 1 : -1;
  let rank: Map<string, number> | undefined;
  const compare = (a: BoardSession, b: BoardSession) => {
    let order = 0;
    if (preferences.sort === "manual") {
      rank ??= new Map(preferences.order.map((id, index) => [id, index]));
      order = (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity);
    }
    if (preferences.sort === "starred") order = Number(b.starred) - Number(a.starred);
    if (preferences.sort === "updated") order = direction * a.updatedAt.localeCompare(b.updatedAt);
    if (preferences.sort === "name") order = direction * compareNames(a.title, b.title);
    return order || a.id.localeCompare(b.id);
  };
  return groups.filter(group => group.sessions.length).map(group => {
    if (boardGroupCollapsed(preferences, group.id)) return {
      id: group.id, label: group.label, machine: group.machine, path: group.path, count: group.sessions.length, lanes: [],
    };
    const ordered = [...group.sessions].sort(compare);
    const lanes: BoardLane[] = statusGroups
      ? boardStates.map(state => ({ id: JSON.stringify([group.id, state]), state, label: boardStateLabels[state], sessions: [] }))
      : [{ id: JSON.stringify([group.id, "all"]), label: "Sessions", sessions: ordered }];
    if (statusGroups) {
      const byState = new Map(lanes.map(lane => [lane.state, lane]));
      for (const session of ordered) byState.get(boardState(session))!.sessions.push(session);
    }
    return { id: group.id, label: group.label, machine: group.machine, path: group.path, count: ordered.length,
      lanes: lanes.filter(lane => preferences.showEmptyGroups || lane.sessions.length) };
  });
}
