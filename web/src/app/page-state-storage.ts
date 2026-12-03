import { z } from "zod";
import { completionNoticeSchema } from "../domain/completion-notifications.ts";

export const PAGE_STATE_KEY = "abr.page-state.v1";
export const READING_STATE_KEY = "abr.reading-state.v1";
const maximumLength = 1_000_000;
const target = z.object({ id: z.string().min(1).max(512), generation: z.string().min(1).max(128) });
// Safari's rubber-band scrolling can report a negative scrollTop for ordinary lists.
const position = z.number().finite().max(100_000_000).transform(value => Math.max(0, value));
const fileWorkspace = z.object({
  files: z.array(z.object({ path: z.string().min(1).max(4096),
    line: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    column: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() }).strict()).max(20).optional(),
  activeFile: z.string().max(4096).optional(),
  sidebarHidden: z.boolean().optional(),
  listWidth: z.number().finite().min(160).max(500).nullable().optional(),
}).strict();
export const pageStateSchema = z.object({
  version: z.literal(1),
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  selection: target.extend({ needsConfirmation: z.boolean().optional() }).nullable(),
  drafts: z.array(target.extend({ text: z.string().max(65536), mode: z.enum(["auto", "immediate", "enqueue"]) })).max(100),
  readResponses: z.array(z.tuple([z.string().min(1).max(512), z.string().min(1).max(128)])).max(512).optional(),
  manualUnread: z.array(z.string().min(1).max(512)).max(512).optional(),
  recentSessions: z.array(z.string().min(1).max(512)).max(100).optional(),
  sessionFileStates: z.array(z.union([
    z.tuple([z.string().min(1).max(512), z.string().min(1).max(4096), z.enum(["changes", "repository"])]),
    z.tuple([z.string().min(1).max(512), z.string().min(1).max(4096), z.enum(["changes", "repository"]), z.array(z.string().min(1).max(4096)).max(256)]),
    z.tuple([z.string().min(1).max(512), z.string().min(1).max(4096), z.enum(["changes", "repository"]),
      z.array(z.string().min(1).max(4096)).max(256), fileWorkspace]),
  ])).max(100).optional(),
  sessionPanel: z.enum(["", "files", "todos", "schedules", "tasks", "agents", "mcp", "lsp", "memory", "skills"]).optional(),
  sessionPanelWidth: z.number().min(220).max(720).nullable().optional(),
  sessionPanelSide: z.enum(["left", "right"]).optional(),
  page: z.enum(["sessions", "spaces", "machines", "notifications", "connections", "settings"]),
  completionNotices: z.array(completionNoticeSchema).max(100).optional(),
  sidebarOpen: z.boolean(), sidebarCollapsed: z.boolean(), filtersOpen: z.boolean(),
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
  caret: z.tuple([z.number().int().min(0).max(65536), z.number().int().min(0).max(65536)]),
  reading: target.extend({
    epoch: z.string().min(1).max(256), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    key: z.string().max(4096), offset: z.number().finite().min(-10_000_000).max(10_000_000),
    inset: z.number().finite().min(0).max(10000).optional(),
    eventId: z.string().min(1).max(128).optional(),
  }).nullable(),
}).strict();
export type SavedPageState = z.infer<typeof pageStateSchema>;
export const readingStateSchema = pageStateSchema.pick({
  version: true, scope: true, selection: true, reading: true, readResponses: true, manualUnread: true, expandedProjects: true, projectOrder: true, sessionOrder: true,
  sessionFileStates: true, sessionPanel: true, sessionPanelWidth: true, sessionPanelSide: true,
});
export type SavedReadingState = z.infer<typeof readingStateSchema>;

function mergeOrder(previous: readonly string[] | undefined, stored: readonly string[] | undefined, incoming: readonly string[] | undefined): string[] | undefined {
  const before = previous ?? [], next = incoming ?? [];
  const changed = before.length !== next.length || before.some((id, index) => next[index] !== id);
  const resolved = changed ? incoming : (stored ?? incoming);
  return resolved === undefined ? undefined : [...resolved];
}

function mergeFileStates(previous: SavedReadingState["sessionFileStates"], stored: SavedReadingState["sessionFileStates"],
  incoming: SavedReadingState["sessionFileStates"]): SavedReadingState["sessionFileStates"] {
  if (!previous && !stored && !incoming) return undefined;
  const before = new Map((previous ?? []).map(entry => [entry[0], entry]));
  const next = new Map((incoming ?? []).map(entry => [entry[0], entry]));
  const merged = new Map((stored ?? []).map(entry => [entry[0], entry]));
  for (const [id, entry] of next) if (JSON.stringify(before.get(id)) !== JSON.stringify(entry)) merged.set(id, entry);
  for (const [id, entry] of before) if (!next.has(id) && JSON.stringify(merged.get(id)) === JSON.stringify(entry)) merged.delete(id);
  return [...merged.values()].slice(-100);
}

/** Apply this tab's read-marker changes without replacing other tabs' progress. */
export function mergeReadingState(previous: SavedReadingState | null, stored: SavedReadingState | null, incoming: SavedReadingState): SavedReadingState {
  if (!stored) return incoming;
  const before = new Map(previous?.readResponses ?? []), next = new Map(incoming.readResponses ?? []);
  const responses = new Map(stored.readResponses ?? []);
  for (const [id, value] of next) if (before.get(id) !== value) responses.set(id, value);
  for (const [id, value] of before) if (!next.has(id) && responses.get(id) === value) responses.delete(id);
  const oldUnread = new Set(previous?.manualUnread ?? []), newUnread = new Set(incoming.manualUnread ?? []);
  const unread = new Set(stored.manualUnread ?? []);
  for (const id of newUnread) if (!oldUnread.has(id)) unread.add(id);
  for (const id of oldUnread) if (!newUnread.has(id)) unread.delete(id);
  const expandedProjects = mergeOrder(previous?.expandedProjects, stored.expandedProjects, incoming.expandedProjects);
  const projectOrder = mergeOrder(previous?.projectOrder, stored.projectOrder, incoming.projectOrder);
  const sessionOrder = mergeOrder(previous?.sessionOrder, stored.sessionOrder, incoming.sessionOrder);
  const sessionFileStates = mergeFileStates(previous?.sessionFileStates, stored.sessionFileStates, incoming.sessionFileStates);
  const sessionPanel = previous?.sessionPanel === incoming.sessionPanel ? stored.sessionPanel ?? incoming.sessionPanel : incoming.sessionPanel;
  const sessionPanelSide = previous?.sessionPanelSide === incoming.sessionPanelSide ? stored.sessionPanelSide ?? incoming.sessionPanelSide : incoming.sessionPanelSide;
  const sessionPanelWidth = previous?.sessionPanelWidth === incoming.sessionPanelWidth && stored.sessionPanelWidth !== undefined
    ? stored.sessionPanelWidth : incoming.sessionPanelWidth;
  return { ...incoming, readResponses: [...responses].slice(-512), manualUnread: [...unread].slice(-512),
    ...(expandedProjects === undefined ? {} : { expandedProjects }),
    ...(projectOrder === undefined ? {} : { projectOrder }),
    ...(sessionOrder === undefined ? {} : { sessionOrder }),
    ...(sessionFileStates === undefined ? {} : { sessionFileStates }),
    ...(sessionPanel === undefined ? {} : { sessionPanel }),
    ...(sessionPanelSide === undefined ? {} : { sessionPanelSide }),
    ...(sessionPanelWidth === undefined ? {} : { sessionPanelWidth }) };
}

export class PageStateStorage<T extends { scope: string } = SavedPageState> {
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
      console.warn(`[abr page state] ${message}`);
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
    let value: unknown;
    try { value = raw.length <= maximumLength ? JSON.parse(raw) : null; }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; value = null; }
    if (this.key === PAGE_STATE_KEY && value && typeof value === "object") {
      if ("boardPreferences" in value) delete value.boardPreferences;
      if ("boardWorkspace" in value) delete value.boardWorkspace;
      if ("page" in value && value.page === "boards") value.page = "spaces";
    }
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      this.clear();
      this.report("Invalid saved page state was discarded.");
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
    const serialized = JSON.stringify(parsed.data);
    if (serialized.length > maximumLength) {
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
