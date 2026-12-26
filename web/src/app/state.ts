import { createStore, produce, reconcile } from "solid-js/store";
import type { Session } from "../domain/model.ts";
import type { SessionAge, SessionSort } from "../domain/session-recency.ts";
import type { ProjectColor } from "../../../src/protocol/project-colors.ts";
import type { AgentMode } from "../../../src/protocol.ts";
import type { IssueSidebarState } from "./page-state-storage.ts";

export type WorkspacePage = "sessions" | "project" | "machines" | "connections" | "settings" | "inbox";
export type SidebarGroup = Exclude<WorkspacePage, "settings" | "project" | "inbox">;
export type SessionPanelKind = "" | "files" | "browser" | "todos" | "schedules" | "tasks" | "agents" | "mcp" | "lsp" | "memory" | "skills";
export interface CreatingSessionRow { id: string; cwd: string; machineId: string; projectAlias?: string; draftId?: string }
export interface IssueWindow {
  projectId: string;
  issueId: number;
  id: string;
  generation: string;
  maximized: boolean;
  panel?: SessionPanelKind;
}
export interface IssueAgent extends IssueWindow {
  status: "draft" | "starting" | "linking" | "ready";
}
type InventorySession = Pick<Session, "id" | "generation" | "cwd" | "machineId" | "connected" | "updatedAt" | "historyUpdatedAt"> & {
  title: string; projectAlias: string; machineName: string; machineConnected: boolean;
  status: string; statusTone: string;
};
export interface SessionRow extends Pick<Session, "historyUpdatedAt"> {
  id: string;
  generation: string;
  title: string;
  cwd: string;
  path: string;
  starred: boolean;
  status: string;
  statusTone: string;
  source: string;
  sourceLabel: string;
  machineId: string;
  machineName: string;
  projectAlias?: string;
  model: string;
  tags: string[];
  shortMachine: string;
  draftState: string;
}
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
}
export interface ControlsView {
  running?: boolean;
  runReconnecting?: boolean;
  models: ModelOption[];
  hasDraft?: boolean;
  canSend?: boolean;
  sending?: boolean;
  agentMode?: AgentMode;
  model?: string;
  modelId?: string;
  modelWait?: string;
  nextModel?: { id: string; name: string; effort?: string | null; tier?: "default" | "long_context" };
  reasoningEffort?: string;
  contextTier?: "default" | "long_context";
  ready?: boolean;
  metadataLive?: boolean;
  readOnly?: boolean;
  interrupt?: boolean;
  showCharacters?: boolean;
  charactersLeft?: string;
  userNavigation?: boolean;
  canChangeMode?: boolean;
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
  filtered?: boolean;
}
export interface UIState {
  compact: boolean;
  wideSettings: boolean;
  settingsReturnPage: Exclude<WorkspacePage, "settings">;
  page: WorkspacePage;
  inboxItem: number | null;
  inboxArchived: boolean;
  projectId: string;
  projectRoute: string;
  projectRefresh: number;
  projectSessions: SessionRow[];
  issueAgent: IssueAgent | null;
  pendingIssueWindow: IssueWindow | null;
  openIssueWindows: IssueWindow[];
  issueWindow: { width: number | null; height: number | null };
  sidebar: boolean;
  sidebarCollapsed: boolean;
  sidebarGroups: Record<SidebarGroup, boolean>;
  selectedMachine: string | null;
  selectedAccount: string | null;
  sidebarExpanded: boolean;
  sidebarPreview: boolean;
  machineRefresh: number;
  inventoryRevision: number;
  creations: CreatingSessionRow[];
  activeCreation: string;
  expandedProjects: string[];
  projectOrder: string[];
  projectColors: Record<string, Pick<ProjectColor, "revision" | "color" | "icon">>;
  projectAppearanceEdits: Record<string, Partial<Pick<ProjectColor, "color" | "icon">> | undefined>;
  sessionOrder: string[];
  favoriteBusy: string[];
  contextOpen: boolean;
  filtersOpen: boolean;
  sessionQuery: string;
  sessionScroll: number;
  issueSidebar: IssueSidebarState;
  searchingIssues: boolean;
  composerPanel: "" | "mode" | "model" | "usage";
  usagePage: "summary" | "context";
  sessionPanel: SessionPanelKind;
  sessionPanelWidth: number | null;
  sessionPanelHeight: number | null;
  sessionPanelSide: "left" | "right";
  editor: { mode: "name" | "tags"; busy: boolean; title: string; conflict: boolean };
  signedIn: boolean;
  auth: { busy: boolean; required: boolean; label: string; signout: string; signingOut?: boolean };
  connection: { connected: boolean; reconnecting: boolean; degraded: boolean; reason: string; label: string };
  refreshing: string;
  notices: Record<string, string>;
  theme: "light" | "dark";
  selected: boolean;
  selectedId: string;
  target: TargetView;
  inspector: TargetView & { id?: string; extensionVersion?: string; nativeSessionId?: string; user?: string };
  controls: ControlsView;
  usage: NonNullable<Session["usage"]> | null;
  registry: RegistryView;
  inventorySessions: InventorySession[];
  machine: { rows: MachineRow[]; all: MachineRow[];
    total: number; online: number; matches: number; filtered: boolean; filtersOpen: boolean; status: "all" | "online" | "offline" };
  dialogs: Record<string, boolean>;
  toast: string;
}

function initialView(): UIState { return {
  compact: false,
  wideSettings: false,
  settingsReturnPage: "sessions",
  page: "sessions",
  inboxItem: null,
  inboxArchived: false,
  sidebar: false,
  sidebarCollapsed: false,
  sidebarGroups: { sessions: true, machines: false, connections: false },
  selectedMachine: null,
  selectedAccount: null,
  sidebarExpanded: true,
  sidebarPreview: false,
  machineRefresh: 0,
  inventoryRevision: 0,
  creations: [],
  activeCreation: "",
  expandedProjects: [],
  projectOrder: [],
  projectColors: {},
  projectAppearanceEdits: {},
  sessionOrder: [],
  favoriteBusy: [],
  contextOpen: false,
  filtersOpen: false,
  sessionQuery: "",
  sessionScroll: 0,
  searchingIssues: false,
  issueSidebar: { active: false, query: "", scroll: 0, collapsed: [], expandedIssues: [],
    status: "Open", priority: "All", label: "", machine: "all", sort: "Priority" },
  composerPanel: "",
  usagePage: "summary",
  sessionPanel: "",
  sessionPanelWidth: null,
  sessionPanelHeight: null,
  sessionPanelSide: "right",
  editor: { mode: "name", busy: false, title: "", conflict: false },
  signedIn: false,
  auth: { busy: true, required: false, label: "Connecting", signout: "Sign in" },
  connection: { connected: false, reconnecting: false, degraded: false, reason: "", label: "Connecting" },
  refreshing: "",
  notices: {},
  theme: "light",
  selected: false,
  selectedId: "",
  target: {},
  inspector: {},
  controls: { models: [] },
  usage: null,
  registry: { sessions: [], machines: [], tags: [], counts: {}, scopes: {}, total: 0, matches: 0, status: "all", age: "all", sort: "manual" },
  inventorySessions: [],
  projectId: "",
  projectRoute: "",
  projectRefresh: 0,
  projectSessions: [],
  issueAgent: null,
  pendingIssueWindow: null,
  openIssueWindows: [],
  issueWindow: { width: null, height: null },
  machine: { rows: [], all: [], total: 0, online: 0, matches: 0, filtered: false, filtersOpen: false, status: "all" },
  dialogs: {},
  toast: "",
}; }
export const [view, setView] = createStore<UIState>(initialView());
const historyGuards = new Set<() => boolean>();
export function guardHistory(check: () => boolean) {
  historyGuards.add(check);
  return () => historyGuards.delete(check);
}
export function allowHistoryChange() {
  return [...historyGuards].every(check => check());
}
export function notice(id: string, message = "") {
  setView("notices", id, message);
}
const closeHandlers = new Map<string, () => void>();
export function onDialogClose(id: string, handler: () => void) {
  closeHandlers.set(id, handler);
  return () => {
    if (closeHandlers.get(id) !== handler) return;
    closeHandlers.delete(id);
    setView("dialogs", produce(dialogs => { delete dialogs[id]; }));
  };
}
export function resetView() {
  setView(reconcile({
    ...initialView(),
    theme: view.theme,
    compact: view.compact,
  }));
}

type RowUpdate =
  | [section: "registry", key: "sessions", rows: SessionRow[]]
  | [section: "registry", key: "machines", rows: { id: string; label: string }[]]
  | [section: "machine", key: "rows", rows: MachineRow[]]
  | [section: "controls", key: "models", rows: ModelOption[]];
export function updateRows(...args: RowUpdate) {
  if (args[0] === "registry" && args[1] === "sessions") setView("registry", "sessions", reconcile(args[2], { key: "id" }));
  else if (args[0] === "registry") setView("registry", "machines", reconcile(args[2], { key: "id" }));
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

export function issueAgentOpen() {
  const agent = view.issueAgent;
  return !!agent && view.page === "project" && view.projectId === agent.projectId && view.projectRoute === `/i/${agent.issueId}`;
}
export function pendingIssueWindow() {
  const target = view.pendingIssueWindow;
  if (!target || view.page !== "project" || view.projectId !== target.projectId ||
      view.projectRoute !== `/i/${target.issueId}` || issueAgentOpen()) return;
  const session = view.projectSessions.find(row => row.id === target.id && row.generation === target.generation);
  if (session) return { target, session };
}
export function isConversationPage(page: string) {
  if (page === "sessions") return true;
  const agent = view.issueAgent;
  return page === "project" && issueAgentOpen() && !!agent && (agent.generation
    ? view.selectedId === agent.id && view.target.generation === agent.generation
    : view.activeCreation === agent.id);
}
export function visibleWorkspacePage() {
  return view.page === "settings" && view.wideSettings ? view.settingsReturnPage : view.page;
}
export function dialogOpen(id: string) { return view.dialogs[id] === true; }
