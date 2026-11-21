import { z } from "zod";

export const boardStates = ["running", "attention", "unread", "waiting", "idle", "offline"] as const;
export type BoardState = typeof boardStates[number];
export const boardStateLabels: Record<BoardState, string> = {
  running: "Running", attention: "Needs input", unread: "Unread", waiting: "Waiting", idle: "Idle", offline: "Offline",
};
const id = z.string().min(1).max(512);
const cardSchema = z.object({
  collapsed: z.boolean().optional(), expanded: z.boolean().optional(),
  height: z.number().int().min(100).max(640).optional(),
  width: z.number().int().min(260).max(900).optional(),
}).strict();
export const boardPreferencesSchema = z.object({
  layout: z.enum(["grid", "list", "columns"]),
  grouping: z.enum(["project", "machine", "none"]),
  statusGroups: z.boolean(),
  showEmptyGroups: z.boolean().default(false),
  sort: z.enum(["manual", "starred", "updated", "name"]),
  direction: z.enum(["asc", "desc"]),
  query: z.string().max(512),
  status: z.enum(["all", ...boardStates]),
  starredOnly: z.boolean(),
  cardWidth: z.number().int().min(260).max(600),
  cardHeight: z.number().int().min(100).max(640),
  collapsed: z.boolean(),
  projectsCollapsed: z.boolean().default(true),
  expandedProjects: z.array(z.string().min(1).max(16384)).max(128).default([]),
  collapsedGroups: z.array(z.string().min(1).max(16384)).max(128),
  cards: z.array(z.tuple([id, cardSchema])).max(256),
  order: z.array(id).max(2048),
}).strict();
export type BoardPreferences = z.infer<typeof boardPreferencesSchema>;
export type BoardCardPreferences = z.infer<typeof cardSchema>;

export function defaultBoardPreferences(): BoardPreferences {
  return { layout: "grid", grouping: "project", statusGroups: false, showEmptyGroups: false, sort: "manual", direction: "desc",
    query: "", status: "all", starredOnly: false, cardWidth: 400, cardHeight: 360, collapsed: false,
    projectsCollapsed: true, expandedProjects: [], collapsedGroups: [], cards: [], order: [] };
}

export function boardGroupCollapsed(preferences: BoardPreferences, id: string) {
  return preferences.collapsedGroups.includes(id) || preferences.grouping === "project" &&
    preferences.projectsCollapsed && !preferences.expandedProjects.includes(id);
}

export function updateBoardCard(cards: BoardPreferences["cards"], id: string, patch: BoardCardPreferences): BoardPreferences["cards"] {
  const previous = cards.find(([key]) => key === id)?.[1];
  return [...cards.filter(([key]) => key !== id), [id, { ...previous, ...patch }] as [string, BoardCardPreferences]].slice(-256);
}

export function toggleBoardGroup(groups: string[], id: string) {
  return groups.includes(id) ? groups.filter(key => key !== id) : [...groups, id].slice(-128);
}

export function moveBoardCard(order: readonly string[], all: readonly string[], source: string, target: string, after = false) {
  const available = new Set(all);
  if (!available.has(source) || !available.has(target) || source === target || available.size > 2048) return [...order];
  const next = [...new Set([...order.filter(id => available.has(id)), ...[...available].sort()])].filter(id => id !== source);
  next.splice(next.indexOf(target) + Number(after), 0, source);
  return next;
}
