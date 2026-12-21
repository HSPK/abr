import { projectKey } from "../../../src/protocol/favorites.ts";
import type { ProjectGroup, ProjectSession } from "./types.ts";
import type { SessionSort } from "./session-recency.ts";

export const compareNames = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

export function projectFolderName(cwd: string) {
  return cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd || "No project";
}

type ProjectInfo = Omit<ProjectGroup<ProjectSession>, "sessions">;

function projectInfo(id: string, session: ProjectSession): ProjectInfo {
  return {
    id, path: session.cwd, label: session.projectAlias || projectFolderName(session.cwd),
    machine: session.machineName, machineId: session.machineId,
  };
}

function compareProjects(left: ProjectInfo, right: ProjectInfo) {
  return compareNames(left.label, right.label) ||
    left.path.localeCompare(right.path) || left.machineId.localeCompare(right.machineId);
}

export function projectChoices(sessions: readonly ProjectSession[]) {
  const projects = new Map<string, ProjectInfo>();
  for (const session of sessions) {
    if (!session.cwd) continue;
    const id = projectKey(session.machineId, session.cwd);
    if (!projects.has(id)) projects.set(id, projectInfo(id, session));
  }
  const groups = [...projects.values()].sort(compareProjects);
  const machines = new Map<string, string>();
  const names = new Set<string>(), repeated = new Set<string>();
  for (const group of groups) {
    machines.set(group.machineId, group.machine || group.machineId);
    const name = projectKey(group.machineId, group.label);
    if (names.has(name)) repeated.add(name);
    names.add(name);
  }
  const unique = new Set(machines.values()).size === machines.size;
  return groups.map(({ id, label, machineId, path }) => ({
    value: id, label, machineId, cwd: path, hint: path,
    group: machines.size > 1 ? (unique ? machines.get(machineId) : `${machines.get(machineId)} · ${machineId}`) : undefined,
    detail: repeated.has(projectKey(machineId, label)) ? path : undefined,
  }));
}

export function groupSessionProjects<T extends ProjectSession>(
  sessions: readonly T[], order: readonly string[] = [], sessionOrder: readonly string[] = [], sort: SessionSort = "manual",
) {
  const groups = new Map<string, ProjectGroup<T>>();
  for (const session of sessions) {
    const id = projectKey(session.machineId, session.cwd);
    let group = groups.get(id);
    if (!group) {
      group = { ...projectInfo(id, session), sessions: [] };
      groups.set(id, group);
    }
    group.sessions.push(session);
  }
  const sessionOrderIndex = new Map<string, number>();
  sessionOrder.forEach((id, index) => { if (!sessionOrderIndex.has(id)) sessionOrderIndex.set(id, index); });
  for (const group of groups.values()) {
    if (sort === "manual") group.sessions.sort((a, b) => {
      const starredDiff = Number(Boolean(b.starred)) - Number(Boolean(a.starred));
      if (starredDiff !== 0) return starredDiff;
      const leftOrder = a.id ? (sessionOrderIndex.get(a.id) ?? Infinity) : Infinity;
      const rightOrder = b.id ? (sessionOrderIndex.get(b.id) ?? Infinity) : Infinity;
      return leftOrder === rightOrder ? 0 : leftOrder - rightOrder;
    });
  }
  // The registry ranks all matches before pagination; the first member is the project's newest match.
  if (sort === "updated") return groups;
  const orderIndex = new Map<string, number>();
  order.forEach((id, index) => { if (!orderIndex.has(id)) orderIndex.set(id, index); });
  return new Map([...groups].sort(([, left], [, right]) => {
    const leftOrder = orderIndex.get(left.id) ?? Infinity, rightOrder = orderIndex.get(right.id) ?? Infinity;
    return leftOrder === rightOrder ? compareProjects(left, right) : leftOrder - rightOrder;
  }));
}

export function reorderIds(
  visible: readonly string[], saved: readonly string[], sourceId: string, targetId: string,
  position: "before" | "after" = "before", limit = 1000,
): string[] {
  if (sourceId === targetId || !visible.includes(sourceId) || !visible.includes(targetId)) return [...saved];
  const without = visible.filter(id => id !== sourceId);
  const targetIndex = without.indexOf(targetId);
  if (targetIndex < 0) return [...saved];
  const nextVisible = [...without];
  nextVisible.splice(position === "after" ? targetIndex + 1 : targetIndex, 0, sourceId);
  const visibleSet = new Set(nextVisible);
  const result: string[] = [];
  const seen = new Set<string>();
  let cursor = 0;
  for (const id of saved) {
    if (seen.has(id)) continue;
    if (visibleSet.has(id)) {
      const replacement = nextVisible[cursor++];
      if (replacement !== undefined && !seen.has(replacement)) { result.push(replacement); seen.add(replacement); }
    } else {
      result.push(id); seen.add(id);
    }
  }
  while (cursor < nextVisible.length) {
    const id = nextVisible[cursor++];
    if (!seen.has(id)) { result.push(id); seen.add(id); }
  }
  return result.slice(0, limit);
}

export function reorderProjectIds(
  visible: readonly string[], saved: readonly string[], sourceId: string, targetId: string, position: "before" | "after" = "before",
): string[] {
  return reorderIds(visible, saved, sourceId, targetId, position, 1000);
}

export function moveProjectId(visible: readonly string[], saved: readonly string[], id: string, direction: -1 | 1): string[] {
  const index = visible.indexOf(id);
  const target = visible[index + direction];
  if (index < 0 || !target) return [...saved];
  return reorderProjectIds(visible, saved, id, target, direction < 0 ? "before" : "after");
}

export function reorderSessionIds(
  visibleBucket: readonly string[], saved: readonly string[], sourceId: string, targetId: string, position: "before" | "after" = "before",
): string[] {
  return reorderIds(visibleBucket, saved, sourceId, targetId, position, 2000);
}

export function moveSessionId(visibleBucket: readonly string[], saved: readonly string[], id: string, direction: -1 | 1): string[] {
  const index = visibleBucket.indexOf(id);
  const target = visibleBucket[index + direction];
  if (index < 0 || !target) return [...saved];
  return reorderSessionIds(visibleBucket, saved, id, target, direction < 0 ? "before" : "after");
}
