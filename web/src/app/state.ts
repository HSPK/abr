import { createStore, produce, reconcile } from "solid-js/store";
import type { Session } from "../domain/model.ts";
import type { SessionAge, SessionSort } from "../domain/session-recency.ts";
import type { BoardSession } from "../features/boards/model.ts";
import { defaultBoardWorkspace, type BoardWorkspace } from "../features/boards/tabs.ts";
import {
  readHideToolCalls,
  readRunningMarkStyle,
  writeHideToolCalls,
  writeRunningMarkStyle,
  type RunningMarkStyle,
} from "../shared/running-style.ts";

export type WorkspacePage = "notifications" | "sessions" | "boards" | "machines" | "connections" | "settings";
export type SessionPanelKind = "" | "files" | "todos" | "schedules" | "tasks" | "agents" | "mcp" | "lsp" | "memory" | "skills";
export interface SessionRow {
  id: string;
  generation: string;
  title: string;
  cwd: string;
  path: string;
  selected: boolean;
  starred: boolean;
  status: string;
  statusTone: string;
  source: string;
  sourceLabel: string;
  machineId: string;
  machineLabel: string;
  machineName: string;
  projectAlias?: string;
  model: string;
  tags: string[];
  shortMachine: string;
  draftState: string;
}
export interface NotificationRow { id: string; title: string; status: string; machine: string }
export interface MachineRow {
  id: string;
  alias?: string;
  hostname?: string;
  connected: boolean;
  sessions: number;
  connectedSessions: number;
  lastSeenAt?: string;
  contact: string;
}
export type ModelOption = NonNullable<Session["models"]>[number];
export interface TargetView {
  title?: string;
  source?: string;
  machine?: string;
  machineId?: string;
  path?: string;
  hasPath?: boolean;
  pid?: string;
  capability?: string;
  generation?: string;
  status?: string;
  statusState?: string;
  sdk?: boolean;
  interruptTarget?: string;
}
export interface ControlsView {
  running?: boolean;
  models: ModelOption[];
  canSend?: boolean;
  sending?: boolean;
  model?: string;
  modelId?: string;
  reasoningEffort?: string;
  contextTier?: "default" | "long_context";
  ready?: boolean;
  metadataLive?: boolean;
  readOnly?: boolean;
  interrupt?: boolean;
  showCharacters?: boolean;
  charactersLeft?: string;
  userNavigation?: boolean;
  canInterrupt?: boolean;
  canChangeModel?: boolean;
  modelEnabled?: boolean;
}
export interface RegistryView {
  age: SessionAge;
  sort: SessionSort;
  sessions: SessionRow[];
  machines: { id: string; label: string }[];
  tags: string[];
  counts: Record<string, number>;
  scopes: Record<string, string>;
  total: number;
  matches: number;
  status: string;
  activeFilters?: number;
  starredOnly?: boolean;
  machineId?: string;
  multiMachine?: boolean;
  emptyMessage?: string;
  filtered?: boolean;
}
export interface UIState {
  compact: boolean;
  page: WorkspacePage;
  sidebar: boolean;
  sidebarCollapsed: boolean;
  sidebarExpanded: boolean;
  sidebarPreview: boolean;
  machinePinned: boolean;
  machinePanelWidth: number | null;
  machinePreview: boolean;
  machineRefresh: number;
  inventoryRevision: number;
  expandedProjects: string[];
  projectOrder: string[];
  sessionOrder: string[];
  favoriteBusy: string[];
  contextOpen: boolean;
  filtersOpen: boolean;
  composerPanel: "" | "model" | "usage";
  usagePage: "summary" | "context";
  sessionPanel: SessionPanelKind;
  sessionPanelWidth: number | null;
  editor: { mode: "name" | "tags"; busy: boolean; title: string; conflict: boolean };
  notifications: { sessions: NotificationRow[]; completed: (import("../domain/completion-notifications.ts").CompletionNotice & { title: string })[]; unread: number };
  signedIn: boolean;
  auth: { busy: boolean; required: boolean; label: string; signout: string; signingOut?: boolean };
  connection: { connected: boolean; reconnecting: boolean; degraded: boolean; reason: string; label: string };
  refreshing: string;
  notices: Record<string, string>;
  theme: "light" | "dark";
  runningMarkStyle: RunningMarkStyle;
  hideToolCalls: boolean;
  selected: boolean;
  target: TargetView;
  inspector: TargetView & { id?: string; extensionVersion?: string; nativeSessionId?: string; user?: string };
  controls: ControlsView;
  usage: NonNullable<Session["usage"]> | null;
  registry: RegistryView;
  boards: { sessions: BoardSession[]; refresh: number; workspace: BoardWorkspace };
  machine: { rows: MachineRow[]; all: MachineRow[];
    total: number; online: number; matches: number; filtered: boolean; status: "all" | "online" | "offline" };
  dialogs: Record<string, boolean>;
  toast: string;
}

function initialView(): UIState { return {
  compact: false,
  page: "sessions",
  sidebar: false,
  sidebarCollapsed: false,
  sidebarExpanded: true,
  sidebarPreview: false,
  machinePinned: true,
  machinePanelWidth: null,
  machinePreview: false,
  machineRefresh: 0,
  inventoryRevision: 0,
  expandedProjects: [],
  projectOrder: [],
  sessionOrder: [],
  favoriteBusy: [],
  contextOpen: false,
  filtersOpen: false,
  composerPanel: "",
  usagePage: "summary",
  sessionPanel: "",
  sessionPanelWidth: null,
  editor: { mode: "name", busy: false, title: "", conflict: false },
  notifications: { sessions: [], completed: [], unread: 0 },
  signedIn: false,
  auth: { busy: true, required: false, label: "Connecting", signout: "Sign in" },
  connection: { connected: false, reconnecting: false, degraded: false, reason: "", label: "Connecting" },
  refreshing: "",
  notices: {},
  theme: "light",
  runningMarkStyle: typeof window === "undefined" ? "dots" : readRunningMarkStyle(),
  hideToolCalls: typeof window === "undefined" ? false : readHideToolCalls(),
  selected: false,
  target: {},
  inspector: {},
  controls: { models: [] },
  usage: null,
  registry: { sessions: [], machines: [], tags: [], counts: {}, scopes: {}, total: 0, matches: 0, status: "all", age: "all", sort: "manual" },
  boards: { sessions: [], refresh: 0, workspace: defaultBoardWorkspace() },
  machine: { rows: [], all: [], total: 0, online: 0, matches: 0, filtered: false, status: "all" },
  dialogs: {},
  toast: "",
}; }
export const [view, setView] = createStore<UIState>(initialView());
const closeHandlers = new Map<string, () => void>();
export function onDialogClose(id: string, handler: () => void) {
  closeHandlers.set(id, handler);
  return () => {
    if (closeHandlers.get(id) !== handler) return;
    closeHandlers.delete(id);
    setView("dialogs", produce(dialogs => { delete dialogs[id]; }));
  };
}
export function setRunningMarkStyle(style: RunningMarkStyle) {
  setView("runningMarkStyle", style);
  writeRunningMarkStyle(style);
}

export function setHideToolCalls(hidden: boolean) {
  setView("hideToolCalls", hidden);
  writeHideToolCalls(hidden);
}

export function resetView() {
  setView(reconcile({
    ...initialView(),
    theme: view.theme,
    runningMarkStyle: view.runningMarkStyle,
    hideToolCalls: view.hideToolCalls,
    compact: view.compact,
  }));
}

type RowUpdate =
  | [section: "registry", key: "sessions", rows: SessionRow[]]
  | [section: "registry", key: "machines", rows: { id: string; label: string }[]]
  | [section: "notifications", key: "sessions", rows: NotificationRow[]]
  | [section: "machine", key: "rows", rows: MachineRow[]]
  | [section: "controls", key: "models", rows: ModelOption[]];
export function updateRows(...args: RowUpdate) {
  if (args[0] === "registry" && args[1] === "sessions") setView("registry", "sessions", reconcile(args[2], { key: "id" }));
  else if (args[0] === "registry") setView("registry", "machines", reconcile(args[2], { key: "id" }));
  else if (args[0] === "notifications") setView("notifications", "sessions", reconcile(args[2], { key: "id" }));
  else if (args[0] === "machine") setView("machine", "rows", reconcile(args[2], { key: "id" }));
  else setView("controls", "models", reconcile(args[2], { key: "id" }));
}

export function openDialog(id: string) {
  setView("dialogs", id, true);
}

export function closeDialog(id: string) {
  if (!view.dialogs[id]) return;
  setView("dialogs", id, false);
  closeHandlers.get(id)?.();
}

export function dialogOpen(id: string) { return view.dialogs[id] === true; }
