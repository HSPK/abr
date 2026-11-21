import { z } from "zod";
import { boardPreferencesSchema, defaultBoardPreferences, type BoardPreferences } from "./preferences.ts";

export const MAX_BOARD_TABS = 16;
export const boardTabTypes = ["projects", "machines", "status", "starred", "custom"] as const;
export type BoardTabType = typeof boardTabTypes[number];
export const boardTabLabels: Record<BoardTabType, string> = {
  projects: "Projects", machines: "Machines", status: "Status", starred: "Starred", custom: "Custom",
};
export const boardTabNameSchema = z.string().trim().min(1, "Enter a tab name.").max(64, "Use at most 64 characters.");
const tabId = z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/);
export const boardWorkspaceSchema = z.object({
  activeId: tabId,
  tabs: z.array(z.object({
    id: tabId, name: boardTabNameSchema, type: z.enum(boardTabTypes), preferences: boardPreferencesSchema,
  }).strict()).min(1).max(MAX_BOARD_TABS),
}).strict().refine(value => new Set(value.tabs.map(tab => tab.id)).size === value.tabs.length &&
  value.tabs[0].id === "projects" && value.tabs[0].type === "projects" &&
  value.tabs.some(tab => tab.id === value.activeId), "Invalid board tab identities.");
export type BoardWorkspace = z.infer<typeof boardWorkspaceSchema>;
export type BoardTab = BoardWorkspace["tabs"][number];

export function boardTabPreferences(type: BoardTabType): BoardPreferences {
  const defaults = defaultBoardPreferences();
  if (type === "machines") return { ...defaults, grouping: "machine", projectsCollapsed: false };
  if (type === "status") return { ...defaults, grouping: "none", layout: "columns", statusGroups: true, projectsCollapsed: false };
  if (type === "starred") return { ...defaults, grouping: "none", starredOnly: true, sort: "updated", projectsCollapsed: false };
  if (type === "custom") return { ...defaults, grouping: "none", projectsCollapsed: false };
  return defaults;
}

export function defaultBoardWorkspace(legacy?: BoardPreferences): BoardWorkspace {
  const projects: BoardTab = { id: "projects", name: "Projects", type: "projects",
    preferences: legacy?.grouping === "project" ? legacy : defaultBoardPreferences() };
  if (legacy && legacy.grouping !== "project") return { activeId: "saved-view", tabs: [
    projects, { id: "saved-view", name: "Saved view", type: "custom", preferences: legacy },
  ] };
  return { activeId: projects.id, tabs: [projects] };
}

export function activeBoardTab(workspace: BoardWorkspace): BoardTab {
  const tab = workspace.tabs.find(tab => tab.id === workspace.activeId);
  if (!tab) throw new Error("The selected board tab is missing.");
  return tab;
}

export function addBoardTab(workspace: BoardWorkspace, id: string, type: BoardTabType, name: string): BoardWorkspace {
  if (workspace.tabs.length >= MAX_BOARD_TABS) throw new Error(`Up to ${MAX_BOARD_TABS} board tabs can be saved. Remove a tab before adding another.`);
  if (workspace.tabs.some(tab => tab.id === id)) throw new Error("This board tab already exists.");
  return { activeId: tabId.parse(id), tabs: [...workspace.tabs,
    { id, type, name: boardTabNameSchema.parse(name), preferences: boardTabPreferences(type) }] };
}

export function removeBoardTab(workspace: BoardWorkspace, id: string): BoardWorkspace {
  if (id === "projects") throw new Error("The default Projects tab cannot be removed.");
  const index = workspace.tabs.findIndex(tab => tab.id === id);
  if (index < 0) throw new Error("This board tab no longer exists.");
  return { activeId: workspace.activeId === id ? workspace.tabs[index - 1].id : workspace.activeId,
    tabs: workspace.tabs.filter(tab => tab.id !== id) };
}
