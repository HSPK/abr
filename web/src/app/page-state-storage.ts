import { z } from "zod";
import { completionNoticeSchema } from "../domain/completion-notifications.ts";
import { boardPreferencesSchema } from "../features/boards/preferences.ts";
import { boardWorkspaceSchema } from "../features/boards/tabs.ts";

export const PAGE_STATE_KEY = "abr.page-state.v1";
const maximumLength = 1_000_000;
const target = z.object({ id: z.string().min(1).max(512), generation: z.string().min(1).max(128) });
const position = z.number().finite().min(0).max(100_000_000);
export const pageStateSchema = z.object({
  version: z.literal(1),
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  selection: target.extend({ needsConfirmation: z.boolean().optional() }).nullable(),
  drafts: z.array(target.extend({ text: z.string().max(65536), mode: z.enum(["auto", "immediate", "enqueue"]) })).max(100),
  readResponses: z.array(z.tuple([z.string().min(1).max(512), z.string().min(1).max(128)])).max(512).optional(),
  manualUnread: z.array(z.string().min(1).max(512)).max(512).optional(),
  recentSessions: z.array(z.string().min(1).max(512)).max(100).optional(),
  sessionFileStates: z.array(z.tuple([
    z.string().min(1).max(512), z.string().min(1).max(4096), z.enum(["changes", "repository"]),
  ])).max(100).optional(),
  sessionPanel: z.enum(["", "files", "todos", "schedules", "tasks", "agents", "mcp", "lsp", "memory", "skills"]).optional(),
  sessionPanelWidth: z.number().min(220).max(720).nullable().optional(),
  page: z.enum(["sessions", "boards", "machines", "notifications", "connections", "settings"]),
  boardPreferences: boardPreferencesSchema.optional(),
  boardWorkspace: boardWorkspaceSchema.optional(),
  completionNotices: z.array(completionNoticeSchema).max(100).optional(),
  sidebarOpen: z.boolean(), sidebarCollapsed: z.boolean(), filtersOpen: z.boolean(),
  machinePinned: z.boolean().optional(),
  machinePanelWidth: z.number().finite().min(180).max(480).nullable().optional(),
  sessionTable: z.boolean().optional(), // Accept old snapshots without restoring the removed layout.
  collapsedProjects: z.array(z.string().max(16384)).max(1000),
  sidebarWidth: z.number().finite().min(1).max(480).nullable(),
  composerHeight: z.number().finite().min(44).max(420).nullable(),
  theme: z.enum(["light", "dark"]).nullable(),
  query: z.string().max(65536), machine: z.string().max(128), tag: z.string().max(32),
  status: z.enum(["all", "working", "attention", "offline"]),
  starredOnly: z.boolean().optional(),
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

export class PageStateStorage {
  private last: string | null = null;
  private failure = "";
  private storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">;
  private notify: (message: string) => void;
  constructor(storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">, notify: (message: string) => void) {
    this.storage = storage;
    this.notify = notify;
  }
  private report(message: string) {
    if (this.failure !== message) {
      this.failure = message;
      console.warn(`[abr page state] ${message}`);
      this.notify(message);
    }
  }
  read(scope: string): SavedPageState | null {
    let raw: string | null;
    try { raw = this.storage().getItem(PAGE_STATE_KEY); }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      this.report("Browser storage is unavailable. Page changes cannot be restored after refresh.");
      return null;
    }
    if (raw === null) return null;
    let value: unknown;
    try { value = raw.length <= maximumLength ? JSON.parse(raw) : null; }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; value = null; }
    const parsed = pageStateSchema.safeParse(value);
    if (!parsed.success) {
      this.clear();
      this.report("Invalid saved page state was discarded.");
      return null;
    }
    if (parsed.data.scope !== scope) { this.clear(); return null; }
    this.last = raw;
    return parsed.data;
  }
  write(value: SavedPageState) {
    const parsed = pageStateSchema.safeParse(value);
    const serialized = parsed.success ? JSON.stringify(parsed.data) : "";
    if (!serialized || serialized.length > maximumLength) {
      this.clear();
      this.report("Page state is too large to save. Keep a copy of your drafts before refreshing.");
      return;
    }
    if (serialized === this.last) return;
    try { this.storage().setItem(PAGE_STATE_KEY, serialized); this.last = serialized; this.failure = ""; }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      this.clear();
      this.report("Browser storage could not save page state. Keep a copy of your drafts before refreshing.");
    }
  }
  clear() {
    this.last = null;
    try { this.storage().removeItem(PAGE_STATE_KEY); }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      this.report("Browser storage could not clear saved page state.");
    }
  }
}
