import { z } from "zod";
import { messagePositionSchema } from "../../../src/protocol/message-pins.ts";

export const PAGE_STATE_KEY = "abr.page-state.v1";
export const READING_STATE_KEY = "abr.reading-state.v1";
const maximumLength = 1_000_000;
const target = z.object({ id: z.string().min(1).max(512), generation: z.string().min(1).max(128) });
// Safari's rubber-band scrolling can report a negative scrollTop for ordinary lists.
const position = z.number().finite().max(100_000_000).transform(value => Math.max(0, value));
const issueSidebar = z.object({
  active: z.boolean(), query: z.string().max(65536), scroll: position,
  collapsed: z.array(z.string().max(26000)).max(1000),
  expandedIssues: z.array(z.string().max(26016)).max(1000).default([]),
  status: z.enum(["Open", "All", "Backlog", "Todo", "In progress", "In review", "Done", "Canceled"]),
  priority: z.enum(["All", "None", "Urgent", "High", "Medium", "Low"]),
  label: z.string().max(40), machine: z.string().max(128), sort: z.enum(["Priority", "Issue ID", "Title"]),
}).strict();
export type IssueSidebarState = z.infer<typeof issueSidebar>;
const panelKind = z.enum(["", "files", "browser", "todos", "schedules", "tasks", "agents", "mcp", "lsp", "memory", "skills"]);
const panelWidth = z.number().finite().min(220).nullable();
const panelSide = z.enum(["left", "right"]);
const panelSettings = z.object({
  panel: panelKind, lastPanel: panelKind, width: panelWidth, side: panelSide,
  height: z.number().finite().positive().optional(),
}).strict();
export type SessionPanelSettings = z.infer<typeof panelSettings>;
const fileWorkspace = z.object({
  files: z.array(z.object({ path: z.string().min(1).max(4096), preview: z.boolean().optional(),
    line: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    column: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() }).strict()).max(20).optional(),
  activeFile: z.string().max(4096).optional(),
  sidebarHidden: z.boolean().optional(),
  listWidth: z.number().finite().min(1).nullable().optional(),
}).strict();
export const pageStateSchema = z.object({
  version: z.literal(1),
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  selection: target.extend({ needsConfirmation: z.boolean().optional() }).nullable(),
  drafts: z.array(target.extend({ text: z.string().max(maximumLength), mode: z.enum(["auto", "immediate", "enqueue"]).optional() })).max(100),
  recentSessions: z.array(z.string().min(1).max(512)).max(100).optional(),
  sessionFileStates: z.array(z.union([
    z.tuple([z.string().min(1).max(512), z.string().min(1).max(4096), z.enum(["changes", "repository"])]),
    z.tuple([z.string().min(1).max(512), z.string().min(1).max(4096), z.enum(["changes", "repository"]), z.array(z.string().min(1).max(4096)).max(256)]),
    z.tuple([z.string().min(1).max(512), z.string().min(1).max(4096), z.enum(["changes", "repository"]),
      z.array(z.string().min(1).max(4096)).max(256), fileWorkspace]),
  ])).max(100).optional(),
  sessionPanelStates: z.array(z.tuple([z.string().min(1).max(512), panelSettings])).max(100).optional(),
  sessionBrowserStates: z.array(z.tuple([z.string().min(1).max(32768), z.object({
    tabs: z.array(z.string().max(8192)).min(1).max(8), active: z.number().int().min(0).max(7), expanded: z.boolean(),
  }).strict()])).max(24).optional(),
  sessionPanel: panelKind.optional(),
  sessionPanelWidth: panelWidth.optional(),
  sessionPanelSide: panelSide.optional(),
  page: z.enum(["sessions", "focus", "project", "machines", "connections", "settings", "inbox"])
    .transform(page => page === "focus" ? "sessions" : page),
  projectId: z.string().max(26000).optional(),
  openIssueWindows: z.array(target.extend({
    projectId: z.string().min(1).max(26000), issueId: z.number().int().positive(), maximized: z.boolean(), panel: panelKind.optional(),
  }).strict()).max(24).optional(),
  sidebarOpen: z.boolean(), sidebarCollapsed: z.boolean(), filtersOpen: z.boolean(),
  issueSidebar: issueSidebar.optional(),
  navigationCollapsed: z.boolean().optional(),
  sidebarGroups: z.object({ sessions: z.boolean(), machines: z.boolean(), connections: z.boolean() }).optional(),
  selectedMachine: z.string().max(512).nullable().optional(),
  selectedAccount: z.string().max(512).nullable().optional(),
  machinePinned: z.boolean().optional(),
  machinePanelWidth: z.number().finite().min(180).max(480).nullable().optional(),
  sessionTable: z.boolean().optional(), // Accept old snapshots without restoring the removed layout.
  collapsedProjects: z.array(z.string().max(16384)).max(1000).optional(),
  expandedProjects: z.array(z.string().max(16384)).max(1000).optional(),
  projectOrder: z.array(z.string().max(16384)).max(1000).optional(),
  sessionOrder: z.array(z.string().max(512)).max(2000).optional(),
  sidebarWidth: z.number().finite().min(1).max(480).nullable(),
  composerHeight: z.number().finite().min(44).max(420).nullable(),
  theme: z.enum(["light", "dark"]).nullable(),
  query: z.string().max(65536), machine: z.string().max(128), tag: z.string().max(32),
  status: z.enum(["all", "working", "attention", "offline"]),
  starredOnly: z.boolean().optional(),
  sessionAge: z.enum(["all", "recent", "older"]).optional(),
  sessionSort: z.enum(["manual", "updated"]).optional(),
  machineQuery: z.string().max(65536), machineStatus: z.enum(["all", "online", "offline"]),
  visibleSessions: z.number().int().min(1).max(100000), visibleMachines: z.number().int().min(1).max(100000),
  sidebarScroll: position, machineScroll: position, userIndexOpen: z.boolean(),
  caret: z.tuple([z.number().int().min(0).max(maximumLength), z.number().int().min(0).max(maximumLength)]),
  reading: target.extend({
    epoch: z.string().min(1).max(256), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    key: z.string().max(4096), offset: z.number().finite().min(-10_000_000).max(10_000_000),
    inset: z.number().finite().min(0).max(10000).optional(),
    eventId: z.string().min(1).max(128).optional(),
  }).nullable(),
}).strict();
export type SavedPageState = z.infer<typeof pageStateSchema>;

function parseSnapshot(raw: string): unknown {
  try { return raw.length <= maximumLength ? JSON.parse(raw) : null; }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; return null; }
}

// Only the tab's explicit color preference can be used before the server confirms the scope.
export function connectingTheme() {
  try {
    const raw = window.sessionStorage.getItem(PAGE_STATE_KEY);
    const value = raw && parseSnapshot(raw);
    if (value && typeof value === "object" && "theme" in value) {
      return pageStateSchema.shape.theme.safeParse(value.theme).data;
    }
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
  return null;
}

export const readingStateSchema = pageStateSchema.pick({
  version: true, scope: true, selection: true, reading: true, expandedProjects: true, projectOrder: true, sessionOrder: true,
  sessionFileStates: true, sessionPanelStates: true, sessionPanel: true, sessionPanelWidth: true, sessionPanelSide: true,
}).extend({
  // Read pins from the browser-only version once; new snapshots omit them.
  messagePins: z.array(z.tuple([z.string().min(1).max(512), z.array(messagePositionSchema).max(64)])).max(100).optional(),
  issueSidebarActive: z.boolean().optional(),
  issueWindow: z.object({ width: z.number().int().positive().nullable(), height: z.number().int().positive().nullable() }).strict().optional(),
});
export type SavedReadingState = z.infer<typeof readingStateSchema>;

function mergeOrder(previous: readonly string[] | undefined, stored: readonly string[] | undefined, incoming: readonly string[] | undefined): string[] | undefined {
  const before = previous ?? [], next = incoming ?? [];
  const changed = before.length !== next.length || before.some((id, index) => next[index] !== id);
  const resolved = changed ? incoming : (stored ?? incoming);
  return resolved === undefined ? undefined : [...resolved];
}

function mergeSessionStates<T extends [string, ...unknown[]]>(previous: T[] | undefined, stored: T[] | undefined,
  incoming: T[] | undefined): T[] | undefined {
  if (!previous && !stored && !incoming) return undefined;
  const before = new Map((previous ?? []).map(entry => [entry[0], entry]));
  const next = new Map((incoming ?? []).map(entry => [entry[0], entry]));
  const merged = new Map((stored ?? []).map(entry => [entry[0], entry]));
  for (const [id, entry] of next) if (JSON.stringify(before.get(id)) !== JSON.stringify(entry)) {
    merged.delete(id);
    merged.set(id, entry);
  }
  for (const [id, entry] of before) if (!next.has(id) && JSON.stringify(merged.get(id)) === JSON.stringify(entry)) merged.delete(id);
  return [...merged.values()].slice(-100);
}

export function mergeReadingState(previous: SavedReadingState | null, stored: SavedReadingState | null, incoming: SavedReadingState): SavedReadingState {
  if (!stored) return incoming;
  const expandedProjects = mergeOrder(previous?.expandedProjects, stored.expandedProjects, incoming.expandedProjects);
  const projectOrder = mergeOrder(previous?.projectOrder, stored.projectOrder, incoming.projectOrder);
  const sessionOrder = mergeOrder(previous?.sessionOrder, stored.sessionOrder, incoming.sessionOrder);
  const sessionFileStates = mergeSessionStates(previous?.sessionFileStates, stored.sessionFileStates, incoming.sessionFileStates);
  const sessionPanelStates = mergeSessionStates(previous?.sessionPanelStates, stored.sessionPanelStates, incoming.sessionPanelStates);
  const issueSidebarActive = (previous?.issueSidebarActive ?? false) === incoming.issueSidebarActive
    ? stored.issueSidebarActive ?? incoming.issueSidebarActive : incoming.issueSidebarActive;
  const issueWindow = previous?.issueWindow?.width === incoming.issueWindow?.width && previous?.issueWindow?.height === incoming.issueWindow?.height
    ? stored.issueWindow ?? incoming.issueWindow : incoming.issueWindow;
  return { ...incoming,
    ...(issueSidebarActive === undefined ? {} : { issueSidebarActive }),
    ...(issueWindow === undefined ? {} : { issueWindow }),
    ...(expandedProjects === undefined ? {} : { expandedProjects }),
    ...(projectOrder === undefined ? {} : { projectOrder }),
    ...(sessionOrder === undefined ? {} : { sessionOrder }),
    ...(sessionFileStates === undefined ? {} : { sessionFileStates }),
    ...(sessionPanelStates === undefined ? {} : { sessionPanelStates }) };
}

export class PageStateStorage<T extends { scope: string; drafts?: SavedPageState["drafts"] } = SavedPageState> {
  private last: string | null = null;
  private failure = "";
  private readonly storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">;
  private readonly notify: (message: string) => void;
  private readonly key: string;
  private readonly schema: z.ZodType<T>;
  constructor(storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">,
    notify: (message: string) => void, key: string, schema: z.ZodType<T>) {
    this.storage = storage;
    this.notify = notify;
    this.key = key;
    this.schema = schema;
  }
  private report(message: string) {
    if (this.failure !== message) {
      this.failure = message;
      console.warn(`[erga page state] ${message}`);
      this.notify(message);
    }
  }
  read(scope: string): T | null {
    let raw: string | null;
    try { raw = this.storage().getItem(this.key); }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      this.report("Browser storage is unavailable. Page changes cannot be restored after refresh.");
      return null;
    }
    if (raw === null) { this.last = null; return null; }
    const value = parseSnapshot(raw);
    if (value && typeof value === "object") {
      if ("readResponses" in value) delete value.readResponses;
      if ("manualUnread" in value) delete value.manualUnread;
    }
    if (this.key === PAGE_STATE_KEY && value && typeof value === "object") {
      if ("completionNotices" in value) delete value.completionNotices;
      if ("page" in value && value.page === "notifications") value.page = "sessions";
    }
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      this.clear();
      return null;
    }
    if (parsed.data.scope !== scope) { this.clear(); return null; }
    this.last = raw;
    return parsed.data;
  }
  write(value: T) {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      const fields = parsed.error.issues.slice(0, 3).map(issue => issue.path.join(".") || "snapshot").join(", ");
      this.clear();
      this.report(`Page state could not be saved (invalid ${fields}). Keep a copy of your drafts before refreshing.`);
      return;
    }
    // JSON escaping can only increase the length of the validated draft text.
    const draftLength = parsed.data.drafts?.reduce((sum, draft) => sum + draft.text.length, 0) ?? 0;
    let serialized = draftLength > maximumLength ? null : JSON.stringify(parsed.data);
    if (serialized && serialized.length > maximumLength && "sessionBrowserStates" in parsed.data) {
      // Restorable addresses must never displace an otherwise valid draft.
      serialized = JSON.stringify({ ...parsed.data, sessionBrowserStates: undefined });
    }
    if (serialized === null || serialized.length > maximumLength) {
      this.clear();
      this.report("Page state is too large to save. Keep a copy of your drafts before refreshing.");
      return;
    }
    if (serialized === this.last) return;
    try { this.storage().setItem(this.key, serialized); this.last = serialized; this.failure = ""; }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      this.clear();
      this.report("Browser storage could not save page state. Keep a copy of your drafts before refreshing.");
    }
  }
  clear() {
    this.last = null;
    try { this.storage().removeItem(this.key); }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      this.report("Browser storage could not clear saved page state.");
    }
  }
}
