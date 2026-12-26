import { DatabaseSync, type StatementSync, type SQLInputValue } from "node:sqlite";
import { chmodSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { ZodError } from "zod";
import {
  commandSchema, commandMetadataSchema, eventSchema, machineSchema, resultSchema, sessionSchema, sessionAnnotationsSchema, toolDetailsSchema,
  type BridgeEvent, type Command, type CommandMetadata, type CommandResult, type Machine, type Session, type SessionAnnotations, type ToolDetails,
} from "../protocol.js";
import { compactPublicEvent, hasRecordedToolContent, mergeToolDetails, messageText, preview, projectEvent, publicEvent } from "../history/event-public.js";
import { foldExcludedToolEvents } from "../history/tool-groups.js";
import { navigationPreview } from "../protocol/navigation-protocol.js";
import { responseIdentity } from "../../extensions/copilot/input.mjs";
import { isNativeAdapter } from "../sessions/session-visibility.js";
import { messageControlIdentity } from "../../extensions/copilot/message-controls.mjs";
import { imageIdentity, MAX_PENDING_INPUT_BYTES } from "../../extensions/copilot/image-input.mjs";
import { CommandConflictError, PendingInputError, MAX_REALTIME_BYTES, type RealtimeSnapshot, type MetadataChange, type CommandClaim, type ResultPage, type ResultWrite, type ResultWriteOutcome } from "./store-protocol.js";
import { favoriteKey, favoriteTargetSchema, favoritesSchema, projectKey, type FavoriteTarget, type FavoriteChange } from "../protocol/favorites.js";
import { applyMessagePin, MAX_MESSAGE_PINS, messagePinMutationSchema, messagePinsSchema, type MessagePinMutation, type MessagePins } from "../protocol/message-pins.js";
import { inventoryAliasKey, inventoryAliasSchema, inventoryAliasesSchema, type InventoryAlias } from "../protocol/inventory-aliases.js";
import { projectColorMutationSchema, projectColorSchema, projectColorsSchema, type ProjectColorMutation } from "../protocol/project-colors.js";
import { readMarkerSchema, type ReadMarkerMutation } from "../protocol/read-markers.js";
import { inboxEntry, inboxItem, type InboxEntry, type InboxPage, type InboxQuery, type InboxChange } from "../protocol/inbox.js";
import { changeIssueSession, issueLead, issueSessionLinkSchema, projectSchema, projectTargetSchema, recordActivity, type IssueSessionLink, type Project, type ProjectTarget } from "../protocol/projects.js";
import type { ProjectRead } from "../protocol/project-context.js";
import { mergeProject, type ProjectPatch, type ProjectView } from "../protocol/project-changes.js";
import { ProjectRecords, projectTables } from "./project-records.js";

const LIFECYCLE_REPROJECT_TYPES = new Set(["session.shutdown", "bridge.detached", "session.title_changed"]);
const LIFECYCLE_REPROJECT_SQL = [...LIFECYCLE_REPROJECT_TYPES].map((type) => `'${type}'`).join(",");
const MACHINE_CONTACT_PERSIST_MS = 60000;
export const RETAINED_TABLES = ["sessions", "machines", "commands", "permission_claims", "connection_deliveries", "teams_pending", "browser_sessions", "store_meta", "session_annotations", "session_read_markers", "message_pins", "favorites", "inventory_aliases", "project_colors", "projects", "project_records", "inbox"] as const;

export function commandMetadata(command: Command | CommandMetadata): CommandMetadata {
  const { id, sessionId, generation, kind } = command;
  return commandMetadataSchema.parse({
    id, sessionId, generation, kind,
    ...(kind === "prompt" && command.mode !== undefined ? { mode: command.mode } : {}),
  });
}

export function commandFingerprint(command: Command): string {
  return fingerprintParsedCommand(commandSchema.parse(command));
}

/** Reuse command validation instead of decoding image inputs again. */
function fingerprintParsedCommand(parsed: Command): string {
  const identity: unknown[] = [
    parsed.id, parsed.sessionId, parsed.generation, parsed.kind,
    parsed.kind === "message" ? messageControlIdentity(parsed) : parsed.kind === "respond" ? responseIdentity(parsed) : parsed.kind === "interrupt" ? null : parsed.text,
    parsed.kind === "prompt" ? parsed.mode ?? null : null,
  ];
  if (parsed.kind === "prompt" && parsed.attachments?.length) identity.push(imageIdentity(parsed.attachments));
  if (parsed.kind === "prompt" && parsed.model) identity.push([parsed.model.id, parsed.model.effort, parsed.model.tier, parsed.model.effort === null]);
  if (parsed.kind === "prompt" && parsed.literal) identity.push("literal");
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function compactCommandRow(value: unknown, resultValue: unknown, fingerprint?: string): { body: string; result: string; fingerprint: string } {
  const result = resultSchema.parse(resultValue);
  const full = commandSchema.safeParse(value);
  const metadata = full.success ? commandMetadata(full.data) : commandMetadataSchema.parse(value);
  if (metadata.id !== result.commandId || metadata.sessionId !== result.sessionId || metadata.generation !== result.generation) {
    throw new Error("Stored command receipt target mismatch");
  }
  const canonical = full.success ? fingerprintParsedCommand(full.data) : fingerprint;
  if (!canonical || !/^[a-f0-9]{64}$/.test(canonical) || (fingerprint && fingerprint !== canonical)) {
    throw new Error("Stored command fingerprint is missing or invalid");
  }
  if (result.status === "queued" && !full.success) throw new Error("Queued command delivery body is missing");
  return {
    body: JSON.stringify(result.status === "queued" && full.success ? full.data : metadata),
    result: JSON.stringify(result), fingerprint: canonical,
  };
}

export interface StoredCommand {
  command: CommandMetadata;
  pendingCommand?: Command | undefined;
  fingerprint: string;
  result: CommandResult;
}

export interface StoredEvent { sequence: number; event: BridgeEvent }
export interface HistoryOptions {
  after?: number;
  before?: number;
  tail?: boolean;
  generation?: string;
  view?: "all" | "conversation" | "activity" | "terminal" | "user";
  visible?: boolean;
  compact?: boolean;
  snapshot?: number;
  limit?: number;
  excludeSubagents?: boolean;
  excludeTools?: boolean;
  agentId?: string;
  parentToolCallId?: string;
}
export interface HistoryPage {
  events: StoredEvent[];
  cursor: number;
  oldestCursor: number | null;
  hasEarlier: boolean;
  hasMore: boolean;
  highWatermark: number;
  scanBefore?: number;
}
export interface UserMessageEntry {
  sequence: number;
  id: string;
  sessionId: string;
  generation: string;
  timestamp: string;
  preview: string;
  imageIndices?: number[];
}
export interface UserMessagesPage {
  messages: UserMessageEntry[];
  cursor: number;
  oldestCursor: number | null;
  hasEarlier: boolean;
  hasMore: boolean;
  highWatermark: number;
  scanBefore?: number;
}
export interface SearchOptions {
  q: string;
  after?: number;
  before?: number;
  tail?: boolean;
  generation?: string;
  snapshot?: number;
  limit?: number;
}
export interface SyncOptions {
  after: number;
  usersAfter: number;
  tail?: boolean;
  q?: string;
  searchAfter?: number;
  generation?: string;
  limit?: number;
  excludeSubagents?: boolean;
  excludeTools?: boolean;
}
export interface SyncPage {
  preview?: import("../protocol/navigation-protocol.js").LivePreview;
  events: HistoryPage;
  users: UserMessagesPage;
  search?: HistoryPage;
  highWatermark: number;
}
export interface StoredToolDetails {
  tool: ToolDetails;
  generation: string;
  hasRecordedContent: boolean;
}
export interface ToolDetailsLookup {
  status: "found" | "missing";
  stored?: StoredToolDetails;
}
export interface BrowserSession {
  sessionHash: string;
  credentialFingerprint: string;
  expiresAt: string;
}
export type StoreChange =
  | { type: "inbox" }
  | { type: "sessions" }
  | { type: "projects" }
  | { type: "events"; sessionId: string }
  | { type: "commands" };
interface ProjectionWriter {
  insertProjection: StatementSync;
  insertSearch: StatementSync;
}
type SearchRow = ReturnType<StatementSync["all"]>[number];

export class BridgeStore {
  private readonly db: DatabaseSync;
  private readonly projectionVersion = "9";
  private readonly changeListeners = new Set<(change: StoreChange) => void>();
  private readonly connectedMachines = new Map<string, { lastSeenAt: string; persistedAt: number }>();
  private readonly statements = new Map<string, StatementSync>();
  private closed = false;

  realtimeSnapshot(): RealtimeSnapshot {
    let bytes = 0;
    for (const [table, expression] of [
      ["sessions", "length(body)"], ["session_annotations", "length(body)"],
      ["favorites", "length(body)"],
      ["session_read_markers", "length(session_id)+length(body)"],
      ["message_pins", "length(body)"],
      ["inventory_aliases", "length(body)"],
      ["project_colors", "length(machine_id)+length(cwd)+length(color)+length(icon)"],
      ["machines", "length(id)+coalesce(length(hostname),0)+coalesce(length(last_seen_at),0)"],
      ["browser_sessions", "length(session_hash)+length(credential_fingerprint)+length(expires_at)"],
    ]) {
      const size = this.db.prepare(`SELECT count(*) AS count, coalesce(sum(${expression}),0) AS bytes FROM ${table}`).get()!;
      bytes += Number(size.bytes) * 2 + Number(size.count) * 256;
      if (Number(size.count) > 16384 || bytes > MAX_REALTIME_BYTES) throw new Error("Realtime metadata cache exceeds its limit");
    }
    return {
      sessions: this.sessions(), machines: this.machines(), annotations: this.annotations(), readMarkers: this.readMarkers(),
      browserSessions: this.db.prepare("SELECT session_hash,credential_fingerprint,expires_at FROM browser_sessions").all().map(row => ({
        sessionHash: String(row.session_hash), credentialFingerprint: String(row.credential_fingerprint), expiresAt: String(row.expires_at),
      })),
      pendingBytes: this.pendingPayloadBytes(),
      favorites: this.favorites(),
      messagePins: this.messagePins(),
      aliases: this.aliases(),
      projectColors: this.projectColors(),
    };
  }

  saveRealtime(changes: MetadataChange[], beforeCommit?: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const change of changes) {
        if (change.kind === "session") {
          this.run("INSERT INTO sessions VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", change.value.id, JSON.stringify(change.value));
          this.run("INSERT OR IGNORE INTO machines(id) VALUES (?)", change.value.machineId);
        }
        else this.run(`INSERT INTO machines(id,hostname,last_seen_at) VALUES (?,?,?)
          ON CONFLICT(id) DO UPDATE SET hostname=COALESCE(excluded.hostname,machines.hostname), last_seen_at=excluded.last_seen_at`,
          change.value.id, change.value.hostname ?? null, change.value.lastSeenAt ?? null);
      }
      beforeCommit?.();
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    if (changes.length) this.changed({ type: "sessions" });
  }

  private run(sql: string, ...values: SQLInputValue[]) {
    return this.statement(sql).run(...values);
  }

  /** Reuse prepared statements for the bounded metadata and receipt hot paths. */
  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      if (this.statements.size >= 128) {
        const oldest = this.statements.keys().next().value;
        if (oldest !== undefined) this.statements.delete(oldest);
      }
      this.statements.set(sql, statement);
    }
    return statement;
  }

  persistenceStatus() { return { pendingWrites: 0, pendingBytes: 0, blocked: false, failed: false }; }

  constructor(path: string, private readonly options: { history?: boolean; readOnly?: boolean } = {}) {
    this.db = new DatabaseSync(path, { readOnly: options.readOnly ?? false });
    if (options.readOnly) {
      this.db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY");
      return;
    }
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      PRAGMA temp_store=MEMORY;
      PRAGMA cache_size=-65536;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_annotations (session_id TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_read_markers (session_id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox (
        sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        unread INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS inbox_folder ON inbox(archived, sequence);
      CREATE INDEX IF NOT EXISTS inbox_unread ON inbox(archived, unread);
      CREATE TABLE IF NOT EXISTS message_pins (session_id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, hostname TEXT, last_seen_at TEXT);
      INSERT OR IGNORE INTO machines(id) SELECT DISTINCT json_extract(body, '$.machineId') FROM sessions;
      CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS favorites (key TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inventory_aliases (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS project_colors (machine_id TEXT NOT NULL, cwd TEXT NOT NULL, color TEXT NOT NULL, revision INTEGER NOT NULL, icon TEXT NOT NULL DEFAULT 'cube', PRIMARY KEY(machine_id, cwd));
      CREATE TABLE IF NOT EXISTS projects (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);
      ${projectTables}
      DROP TABLE IF EXISTS focus_receipts;
      DROP TABLE IF EXISTS focus_state;
    `);
    if (!this.db.prepare("PRAGMA table_info(project_colors)").all().some(column => column.name === "icon")) {
      this.db.exec("ALTER TABLE project_colors ADD COLUMN icon TEXT NOT NULL DEFAULT 'cube'");
    }
    if (options.history !== false) this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        session_id TEXT NOT NULL, body TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS events_session ON events(session_id, sequence);
      CREATE INDEX IF NOT EXISTS events_pending ON events(sequence) WHERE delivered=0;
      CREATE INDEX IF NOT EXISTS events_generation ON events(session_id, json_extract(body, '$.generation'), sequence);
      CREATE INDEX IF NOT EXISTS events_message_type ON events(session_id, json_extract(body, '$.generation'), json_extract(body, '$.type'), sequence);
      CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_projection (
        sequence INTEGER PRIMARY KEY,
        id TEXT UNIQUE NOT NULL,
        session_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        type TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        visible INTEGER NOT NULL,
        category TEXT NOT NULL,
        is_user_index INTEGER NOT NULL,
        public_text TEXT NOT NULL,
        search_text TEXT NOT NULL,
        search_indexed INTEGER NOT NULL DEFAULT 0,
        compact_body TEXT NOT NULL,
        tool_call_id TEXT,
        tool_name TEXT,
        agent_id TEXT,
        parent_tool_call_id TEXT,
        status TEXT,
        success INTEGER,
        started_at TEXT,
        ended_at TEXT,
        has_tool_details INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS event_projection_scope ON event_projection(session_id, generation, category, visible, sequence);
      CREATE INDEX IF NOT EXISTS event_projection_session ON event_projection(session_id, sequence);
      CREATE INDEX IF NOT EXISTS event_projection_user ON event_projection(session_id, generation, is_user_index, sequence);
      CREATE INDEX IF NOT EXISTS event_projection_tool ON event_projection(session_id, tool_call_id, generation, agent_id, sequence);
      CREATE INDEX IF NOT EXISTS event_projection_unindexed ON event_projection(session_id, search_indexed, sequence);
      CREATE VIRTUAL TABLE IF NOT EXISTS event_search USING fts5(search_text, content='', tokenize='trigram');
      CREATE TABLE IF NOT EXISTS tool_details (
        session_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT '',
        first_sequence INTEGER NOT NULL,
        last_sequence INTEGER NOT NULL,
        details_body TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(session_id, generation, tool_call_id, agent_id)
      );
      CREATE INDEX IF NOT EXISTS tool_details_lookup ON tool_details(session_id, tool_call_id, generation, agent_id, last_sequence);
      DROP TRIGGER IF EXISTS sessions_delete_private_projection;
      DROP TRIGGER IF EXISTS events_delete_private_projection;
      CREATE TRIGGER sessions_delete_private_projection
      AFTER DELETE ON sessions BEGIN
        DELETE FROM events WHERE session_id=OLD.id;
        DELETE FROM event_projection WHERE session_id=OLD.id;
        DELETE FROM tool_details WHERE session_id=OLD.id;
      END;
      CREATE TRIGGER events_delete_private_projection
      AFTER DELETE ON events BEGIN
        INSERT INTO event_search(event_search,rowid,search_text)
          SELECT 'delete', OLD.sequence, search_text FROM event_projection WHERE sequence=OLD.sequence AND search_text<>'';
        DELETE FROM event_projection WHERE sequence=OLD.sequence;
        DELETE FROM tool_details
          WHERE session_id=OLD.session_id
            AND tool_call_id=COALESCE(json_extract(OLD.body, '$.data.toolCallId'), '');
      END;
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY, body TEXT NOT NULL, result TEXT NOT NULL, fingerprint TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS permission_claims (
        request_hash BLOB PRIMARY KEY, serial_hash BLOB UNIQUE
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS commands_pending_payload ON commands(id,length(CAST(body AS BLOB)))
        WHERE json_extract(result,'$.status')='queued';
      DROP INDEX IF EXISTS commands_pending;
      CREATE TABLE IF NOT EXISTS connection_deliveries (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, receipt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS teams_pending (
        id TEXT PRIMARY KEY, expires INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS browser_sessions (
        session_hash TEXT PRIMARY KEY,
        credential_fingerprint TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS browser_sessions_expires ON browser_sessions(expires_at);
    `);
    if (!this.db.prepare("PRAGMA table_info(commands)").all().some((column) => column.name === "fingerprint")) {
      this.db.exec("ALTER TABLE commands ADD COLUMN fingerprint TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS commands_settled ON commands(id) WHERE json_extract(result,'$.status')<>'queued'");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const update = this.db.prepare("UPDATE commands SET body=?,result=?,fingerprint=? WHERE id=?");
      for (const row of this.db.prepare("SELECT id,body,result,fingerprint FROM commands WHERE fingerprint='' OR json_type(body,'$.text') IS NOT NULL").iterate()) {
        const compact = compactCommandRow(JSON.parse(String(row.body)), JSON.parse(String(row.result)),
          String(row.fingerprint) || undefined);
        update.run(compact.body, compact.result, compact.fingerprint, String(row.id));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      this.db.close();
      throw error;
    }
    if (options.history !== false) {
      this.ensureProjectionVersion();
      this.backfillProjections();
      this.backfillAgentMetadata();
    }
  }

  notifyHistoryChanged(sessionId: string): void {
    this.changed({ type: "events", sessionId });
  }

  private requireHistory(): void {
    if (this.options.history === false) throw new Error("Persistent history is disabled; use the native history source");
  }

  putSession(session: Session): void {
    const previous = this.changeListeners.size ? this.getSession(session.id) : undefined;
    this.run("INSERT INTO sessions VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", session.id, JSON.stringify(session));
    this.run("INSERT OR IGNORE INTO machines(id) VALUES (?)", session.machineId);
    if (!previous || !isDeepStrictEqual({ ...previous, updatedAt: undefined }, { ...session, updatedAt: undefined })) {
      this.changed({ type: "sessions" });
    }
  }

  onChange(listener: (change: StoreChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private changed(change: StoreChange): void {
    if (this.closed) return;
    for (const listener of this.changeListeners) {
      try { listener(change); }
      catch {
        // An observer cannot turn an already committed write into a failed mutation.
        console.error("[erga-store] change listener failed");
      }
    }
  }

  getSession(id: string): Session | undefined {
    const row = this.db.prepare("SELECT body FROM sessions WHERE id=?").get(id);
    return row ? sessionSchema.parse(JSON.parse(String(row.body))) : undefined;
  }

  sessions(): Session[] {
    return this.db.prepare("SELECT body FROM sessions ORDER BY id").all()
      .map((row) => sessionSchema.parse(JSON.parse(String(row.body))));
  }

  sessionName(id: string): string | undefined {
    return this.statement("SELECT json_extract(body,'$.name') AS name FROM session_annotations WHERE session_id=?").get(id)?.name as string | undefined;
  }

  annotations(): Record<string, SessionAnnotations> {
    return Object.fromEntries(this.db.prepare("SELECT session_id,json_remove(body,'$.notifyWhenFinish') AS body FROM session_annotations").all()
      .map(row => [String(row.session_id), sessionAnnotationsSchema.parse(JSON.parse(String(row.body)))]));
  }

  aliases(): InventoryAlias[] {
    return inventoryAliasesSchema.parse(this.db.prepare("SELECT body FROM inventory_aliases ORDER BY key").all()
      .map(row => JSON.parse(String(row.body))));
  }

  getProject(target: ProjectTarget): Project {
    return new ProjectRecords(this.db, projectTargetSchema.parse(target)).full();
  }

  syncProject(target: ProjectTarget, view: ProjectView) {
    return new ProjectRecords(this.db, projectTargetSchema.parse(target)).sync(view);
  }

  readProject({ machineId, cwd, query }: ProjectRead) {
    return new ProjectRecords(this.db, { machineId, cwd }).read(query);
  }

  linkIssueSession(input: IssueSessionLink) {
    const { machineId, cwd, issueId, sessionId, generation } = issueSessionLinkSchema.parse(input);
    const session = this.getSession(sessionId);
    if (!session?.connected || session.generation !== generation || session.adapter !== "extension" ||
        projectKey(session.machineId, session.cwd) !== projectKey(machineId, cwd)) return undefined;
    const project = new ProjectRecords(this.db, { machineId, cwd }).index();
    const plan = project.plan, issue = plan?.issues.find(item => item.id === issueId);
    if (!plan || !issue) return undefined;
    if (issue.sessionIds.includes(sessionId)) return { revision: project.revision, changed: false };
    if (issue.sessionIds.length >= 64) return undefined;
    const linked = recordActivity(changeIssueSession(issue, "link", sessionId),
      issueLead(issue) ? "Started collaborator session" : "Started lead session");
    const saved = this.saveProject({ ...project, plan: { ...plan, issues: plan.issues.map(item => item === issue ? linked : item) } }, project,
      { issues: [{ ...linked, activity: [] }], append: [{ id: issueId, entries: linked.activity.slice(-1) }] });
    return saved && { revision: saved.revision, changed: true };
  }

  setProject(input: Project): Project | undefined {
    return this.saveProject(input, new ProjectRecords(this.db, input).index());
  }

  patchProject(input: ProjectPatch) {
    const { machineId, cwd, patch, ...fields } = input;
    const records = new ProjectRecords(this.db, { machineId, cwd });
    const receipt = (revision: number) => ({ machineId, cwd, revision,
      ...(patch.returnIssue && { issue: records.issueReceipt(patch.returnIssue) }) });
    if (new Set(patch.append?.map(row => row.id)).size !== (patch.append?.length ?? 0)) return;
    const revision = records.appendOnly(input);
    if (revision) {
      this.changed({ type: "projects" });
      return receipt(revision);
    }
    const previous = records.index();
    if (previous.revision !== input.revision) return;
    const known = new Map(previous.plan?.issues.map(row => [row.id, row]));
    const additions = new Map(patch.append?.map(row => [row.id, row.entries]));
    const rows = new Map(patch.issues?.map(row => [row.id, row]));
    if (rows.size !== (patch.issues?.length ?? 0)) return;
    for (const [id, row] of rows) {
      const prior = known.get(id);
      if (prior && row.activity.length) return;
      if (prior) rows.set(id, { ...row, activity: prior.activity });
    }
    for (const [id, entries] of additions) {
      const prior = rows.get(id) ?? known.get(id);
      if (!prior || !known.has(id)) return;
      rows.set(id, { ...prior, activity: [...prior.activity, ...entries] });
    }
    if (patch.clearImages?.some(id => !rows.has(id) || rows.get(id)?.images)) return;
    for (const [before, changed, order] of [
      [previous.documents, patch.documents, patch.documentOrder],
      [previous.plan?.issues, patch.issues, patch.issueOrder],
      [previous.plan?.updates, patch.updates, patch.updateOrder],
      [previous.plan?.milestones, patch.milestones, patch.milestoneOrder],
    ] as const) {
      const ids = new Set<number | string>(before?.map(item => item.id));
      const next = order ? new Set<number | string>(order) : ids;
      const edits = new Set<number | string>(changed?.map(item => item.id));
      if (edits.size !== (changed?.length ?? 0) || changed?.some(item => !next.has(item.id)) ||
          order?.some(id => !ids.has(id) && !edits.has(id))) return;
    }
    if (!fields.plan && (rows.size || patch.milestones || patch.resources || patch.updates)) return;
    const merged = mergeProject(previous, { ...fields, machineId, cwd, changes: { ...patch, issues: [...rows.values()] } });
    const parsed = projectSchema.safeParse(merged);
    if (!parsed.success) return;
    const saved = this.saveProject(parsed.data, previous, patch);
    return saved && receipt(saved.revision);
  }

  private saveProject(input: Project, previous: Project, patch?: ProjectPatch["patch"]): Project | undefined {
    const next = projectSchema.parse({ ...input, revision: input.revision + 1 });
    const key = projectKey(next.machineId, next.cwd);
    if (previous.revision !== input.revision) return undefined;
    // A delayed launch must never attach to a recycled issue number.
    const cursor = previous.plan?.nextIssue ?? 1;
    if (previous.plan && (!next.plan || next.plan.nextIssue < cursor)) return undefined;
    const known = new Map(previous.plan?.issues.map(item => [item.id, item]));
    const checked = new Set<string>();
    for (const issue of next.plan?.issues ?? []) {
      const prior = known.get(issue.id);
      if (!prior && issue.id < cursor) return undefined;
      const priorLead = issueLead(prior);
      // A client omitting the lead must not transfer ownership by reordering or appending links.
      if (!issue.leadSessionId && issue.sessionIds.length) {
        const lead = priorLead ?? issueLead(issue)!;
        if (!issue.sessionIds.includes(lead)) return undefined;
        issue.leadSessionId = lead;
      }
      for (const id of issue.sessionIds) {
        const promoted = id === issue.leadSessionId && id !== priorLead;
        if (checked.has(id) || !promoted && prior?.sessionIds.includes(id)) continue;
        const session = this.getSession(id);
        if (!session || !isNativeAdapter(session.adapter) || projectKey(session.machineId, session.cwd) !== key) return undefined;
        checked.add(id);
      }
    }
    if (!new ProjectRecords(this.db, next).save(next, previous, patch)) return undefined;
    this.changed({ type: "projects" });
    return next;
  }

  projectColors() {
    return projectColorsSchema.parse(this.statement("SELECT machine_id AS machineId,cwd,color,icon,revision FROM project_colors ORDER BY machine_id,cwd").all());
  }

  setProjectColor(input: ProjectColorMutation) {
    const value = projectColorMutationSchema.parse(input);
    const row = this.statement(`INSERT INTO project_colors(machine_id,cwd,color,icon,revision) VALUES (?,?,?,?,1)
      ON CONFLICT(machine_id,cwd) DO UPDATE SET color=coalesce(?,color),icon=coalesce(?,icon),revision=revision+1
      RETURNING machine_id AS machineId,cwd,color,icon,revision`)
      .get(value.machineId, value.cwd, value.color ?? "default", value.icon ?? "cube", value.color ?? null, value.icon ?? null);
    const next = projectColorSchema.parse(row);
    this.changed({ type: "sessions" });
    return next;
  }

  messagePins(): MessagePins[] {
    return this.statement("SELECT body FROM message_pins ORDER BY session_id").all()
      .map(row => messagePinsSchema.parse(JSON.parse(String(row.body))));
  }

  setMessagePin(input: MessagePinMutation): MessagePins | undefined {
    const mutation = messagePinMutationSchema.parse(input);
    const { sessionId } = mutation;
    const row = this.statement("SELECT body FROM message_pins WHERE session_id=?").get(sessionId);
    const previous = row ? messagePinsSchema.parse(JSON.parse(String(row.body))) : { sessionId, revision: 0, items: [] };
    const items = applyMessagePin(previous.items, mutation);
    if (items === previous.items) return previous;
    if (items.length > MAX_MESSAGE_PINS) return undefined;
    // Keep the revision even when the last pin is removed so older replies cannot restore it.
    const next = { sessionId, items, revision: previous.revision + 1 };
    this.run("INSERT INTO message_pins VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET body=excluded.body", sessionId, JSON.stringify(next));
    this.changed({ type: "sessions" });
    return next;
  }

  addInbox(input: InboxEntry) {
    const entry = inboxEntry.parse(input);
    const result = this.run("INSERT INTO inbox(id,body) VALUES (?,?) ON CONFLICT(id) DO NOTHING", entry.id, JSON.stringify(entry));
    if (result.changes) this.changed({ type: "inbox" });
    return !!result.changes;
  }

  inbox({ folder, before, after, selected }: InboxQuery): InboxPage {
    const hasUnread = !!this.statement("SELECT 1 FROM inbox WHERE archived=0 AND unread=1 LIMIT 1").get();
    if (folder === "badge") return { items: [], newer: false, older: false, hasUnread };
    const archived = Number(folder === "archive");
    const parse = (row: SearchRow) => inboxItem.parse({ ...JSON.parse(String(row.body)),
      sequence: row.sequence, unread: !!row.unread, archived: !!row.archived });
    const rows = this.statement(`SELECT * FROM inbox WHERE archived=? AND sequence ${after ? ">?" : "<?"}
      ORDER BY sequence ${after ? "ASC" : "DESC"} LIMIT 40`).all(archived, after ?? before ?? Number.MAX_SAFE_INTEGER);
    if (after) rows.reverse();
    const items = rows.map(parse);
    const focus = selected && this.statement("SELECT * FROM inbox WHERE sequence=?").get(selected);
    const newest = items[0]?.sequence ?? ((before ?? 1) - 1);
    const oldest = items.at(-1)?.sequence ?? ((after ?? Number.MAX_SAFE_INTEGER - 1) + 1);
    return { items, hasUnread, selected: focus ? parse(focus) : undefined,
      newer: !!this.statement("SELECT 1 FROM inbox WHERE archived=? AND sequence>? LIMIT 1").get(archived, newest),
      older: !!this.statement("SELECT 1 FROM inbox WHERE archived=? AND sequence<? LIMIT 1").get(archived, oldest) };
  }

  changeInbox({ sequence, action }: InboxChange) {
    const result = action === "archive" || action === "restore"
      ? this.run("UPDATE inbox SET archived=?, unread=0 WHERE sequence=?", Number(action === "archive"), sequence)
      : this.run("UPDATE inbox SET unread=? WHERE sequence=?", Number(action === "unread"), sequence);
    if (result.changes) this.changed({ type: "inbox" });
    return !!result.changes;
  }

  readMarkers() {
    return Object.fromEntries(this.statement("SELECT session_id,body FROM session_read_markers").all()
      .map(row => [String(row.session_id), readMarkerSchema.parse(JSON.parse(String(row.body)))] as const));
  }

  setReadMarker(input: ReadMarkerMutation) {
    const session = this.getSession(input.sessionId);
    if (!session || !isNativeAdapter(session.adapter) || session.generation !== input.generation ||
        (session.lastResponse?.id ?? null) !== input.responseId) return undefined;
    const row = this.statement("SELECT body FROM session_read_markers WHERE session_id=?").get(input.sessionId);
    const previous = row ? readMarkerSchema.parse(JSON.parse(String(row.body))) : { revision: 0, responseId: null, manualUnread: false };
    const next = { revision: previous.revision + 1, responseId: input.manualUnread ? previous.responseId : input.responseId ?? previous.responseId, manualUnread: input.manualUnread };
    if (next.responseId === previous.responseId && next.manualUnread === previous.manualUnread) return previous;
    if (previous.revision !== input.revision) return undefined;
    this.run("INSERT INTO session_read_markers VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET body=excluded.body", input.sessionId, JSON.stringify(next));
    this.changed({ type: "sessions" });
    return next;
  }

  setAlias(value: InventoryAlias): InventoryAlias | undefined {
    const parsed = inventoryAliasSchema.parse(value);
    const key = inventoryAliasKey(parsed.target), next = inventoryAliasSchema.parse({ ...parsed, revision: parsed.revision + 1 });
    const result = parsed.revision === 0
      ? this.run("INSERT OR IGNORE INTO inventory_aliases(key,body,revision) VALUES (?,?,?)", key, JSON.stringify(next), next.revision)
      : this.run("UPDATE inventory_aliases SET body=?, revision=? WHERE key=? AND revision=?", JSON.stringify(next), next.revision, key, parsed.revision);
    if (Number(result.changes) !== 1) return undefined;
    this.changed({ type: "sessions" });
    return next;
  }

  favorites() {
    return favoritesSchema.parse({
      revision: Number(this.db.prepare("SELECT body FROM favorites WHERE key='revision'").get()?.body ?? 0),
      items: this.db.prepare("SELECT body FROM favorites WHERE key<>'revision' ORDER BY key").all().map(row => JSON.parse(String(row.body))),
    });
  }

  setFavorite(target: FavoriteTarget, starred: boolean): FavoriteChange {
    target = favoriteTargetSchema.parse(target);
    this.db.exec("BEGIN IMMEDIATE");
    let revision: number, changed = false;
    try {
      this.run("INSERT OR IGNORE INTO favorites VALUES ('revision', '0')");
      const key = favoriteKey(target);
      changed = Number(starred
        ? this.run("INSERT OR IGNORE INTO favorites(key,body) VALUES (?,?)", key, JSON.stringify(target)).changes
        : this.run("DELETE FROM favorites WHERE key=?", key).changes) > 0;
      if (changed) this.run("UPDATE favorites SET body=CAST(body AS INTEGER)+1 WHERE key='revision'");
      revision = Number(this.db.prepare("SELECT body FROM favorites WHERE key='revision'").get()!.body);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    if (changed) this.changed({ type: "sessions" });
    return { target, starred, revision };
  }

  setAnnotations(id: string, value: SessionAnnotations): SessionAnnotations | undefined {
    const parsed = sessionAnnotationsSchema.parse(value);
    const next = { ...parsed, revision: parsed.revision + 1 };
    const result = parsed.revision === 0
      ? this.run("INSERT OR IGNORE INTO session_annotations(session_id,body,revision) VALUES (?,?,?)", id, JSON.stringify(next), next.revision)
      : this.run("UPDATE session_annotations SET body=?, revision=? WHERE session_id=? AND revision=?", JSON.stringify(next), next.revision, id, parsed.revision);
    if (Number(result.changes) !== 1) return undefined;
    this.changed({ type: "sessions" });
    return next;
  }

  hasMachine(id: string): boolean {
    return this.statement("SELECT 1 FROM machines WHERE id=?").get(id) !== undefined;
  }

  hasProject(machineId: string, cwd: string): boolean {
    const key = projectKey(machineId, cwd);
    const rows = this.statement("SELECT json_extract(body, '$.cwd') AS cwd FROM sessions WHERE json_extract(body, '$.machineId')=? AND json_extract(body, '$.adapter') IN ('extension','claude','codex')");
    for (const row of rows.iterate(machineId)) {
      if (typeof row.cwd !== "string") throw new Error("Stored project path is invalid");
      if (projectKey(machineId, row.cwd) === key) return true;
    }
    return false;
  }

  machines(): Machine[] {
    return this.db.prepare("SELECT id,hostname,last_seen_at FROM machines ORDER BY id").all().map((row) => {
      const id = String(row.id);
      const contact = this.connectedMachines.get(id);
      const lastSeenAt = contact?.lastSeenAt ?? row.last_seen_at;
      return machineSchema.parse({
        id, connected: contact !== undefined,
        ...(row.hostname === null ? {} : { hostname: row.hostname }),
        ...(lastSeenAt === null ? {} : { lastSeenAt }),
      });
    });
  }

  registerMachine(id: string, hostname?: string): void {
    const previous = this.db.prepare("SELECT hostname FROM machines WHERE id=?").get(id);
    if (this.connectedMachines.has(id) && (hostname === undefined || hostname === previous?.hostname)) {
      this.touchMachine(id);
      return;
    }
    const now = new Date();
    this.run(`INSERT INTO machines(id,hostname,last_seen_at) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET hostname=COALESCE(excluded.hostname,machines.hostname), last_seen_at=excluded.last_seen_at`,
      id, hostname ?? null, now.toISOString());
    this.connectedMachines.set(id, { lastSeenAt: now.toISOString(), persistedAt: now.getTime() });
    this.changed({ type: "sessions" });
  }

  touchMachine(id: string): void {
    const contact = this.connectedMachines.get(id);
    if (!contact) return;
    const now = new Date();
    contact.lastSeenAt = now.toISOString();
    // Keep live HTTP reads current without writing every event/pong or refreshing the browser inventory.
    if (now.getTime() - contact.persistedAt >= MACHINE_CONTACT_PERSIST_MS) {
      this.run("UPDATE machines SET last_seen_at=? WHERE id=?", contact.lastSeenAt, id);
      contact.persistedAt = now.getTime();
    }
  }

  disconnectMachine(id: string): void {
    const contact = this.connectedMachines.get(id);
    if (!contact) return;
    if (Date.parse(contact.lastSeenAt) !== contact.persistedAt) {
      this.run("UPDATE machines SET last_seen_at=? WHERE id=?", contact.lastSeenAt, id);
    }
    this.connectedMachines.delete(id);
    this.changed({ type: "sessions" });
  }

  offline(machineId?: string): Session[] {
    const changed: Session[] = [];
    for (const session of this.sessions()) {
      if (session.connected && (!machineId || session.machineId === machineId)) {
        const offline = { ...session, connected: false, activity: "unknown" as const, updatedAt: new Date().toISOString() };
        this.putSession(offline);
        changed.push(offline);
      }
    }
    return changed;
  }

  addEvent(event: BridgeEvent): boolean {
    this.requireHistory();
    const body = JSON.stringify(event);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db.prepare("INSERT OR IGNORE INTO events(id,session_id,body) VALUES (?,?,?)")
        .run(event.id, event.sessionId, body);
      if (result.changes !== 1) {
        const existing = this.db.prepare("SELECT body FROM events WHERE id=?").get(event.id);
        if (String(existing?.body ?? "") !== body) throw new Error("Event ID was reused with different content");
        this.db.exec("COMMIT");
        return false;
      }
      this.projectStoredEvent(Number(result.lastInsertRowid), event, this.projectionWriter());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.changed({ type: "events", sessionId: event.sessionId });
    return true;
  }

  addEvents(events: BridgeEvent[]): number {
    this.requireHistory();
    let added = 0;
    const changedSessions = new Set<string>();
    const existingStatement = this.db.prepare("SELECT body FROM events WHERE id=?");
    const insertStatement = this.db.prepare("INSERT OR IGNORE INTO events(id,session_id,body) VALUES (?,?,?)");
    const writer = this.projectionWriter();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const event of events) {
        const body = JSON.stringify(event);
        const result = insertStatement.run(event.id, event.sessionId, body);
        if (result.changes === 1) {
          this.projectStoredEvent(Number(result.lastInsertRowid), event, writer);
          added++;
          changedSessions.add(event.sessionId);
        } else {
          const existing = existingStatement.get(event.id);
          if (String(existing?.body ?? "") !== body) throw new Error("Event ID was reused with different content");
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    for (const sessionId of changedSessions) this.changed({ type: "events", sessionId });
    return added;
  }

  events(sessionId: string, after = 0, limit = 100): StoredEvent[] {
    return this.history(sessionId, { after, limit }).events;
  }

  history(sessionId: string, options: HistoryOptions = {}): HistoryPage {
    this.requireHistory();
    const limit = options.limit ?? 100;
    const reversed = options.tail === true || options.before !== undefined;
    const baseScope = this.projectionScope(sessionId, options);
    const upper = this.capturedHighWatermark(baseScope, options.snapshot);
    const foldTools = Boolean(options.excludeTools) && (!options.view || options.view === "all");
    const filter = this.subagentSqlScope(foldTools ? { ...options, excludeTools: false } : options);
    const sql = filter ? `${baseScope.sql} AND ${filter.sql}` : baseScope.sql;
    const scopeValues = filter ? [...baseScope.values, ...filter.values] : baseScope.values;
    const boundary = options.before !== undefined ? " AND p.sequence<?" : options.tail ? "" : " AND p.sequence>?";
    const values: (string | number)[] = [...scopeValues, upper];
    if (options.before !== undefined) values.push(options.before);
    else if (!options.tail) values.push(options.after ?? 0);
    // Older compact rows omitted lifecycle reasons. Repair only selected rows in memory, without a journal migration.
    const bodyColumn = options.compact
      ? `CASE WHEN p.type IN (${LIFECYCLE_REPROJECT_SQL}) THEN e.body ELSE p.compact_body END` : "e.body";
    if (foldTools) {
      const scanLimit = Math.max(limit * 16, 2000);
      const rows = this.db.prepare(`SELECT p.sequence,${bodyColumn} AS body FROM event_projection p JOIN events e ON e.sequence=p.sequence WHERE ${sql} AND p.sequence<=?${boundary} ORDER BY p.sequence ${reversed ? "DESC" : "ASC"} LIMIT ?`)
        .all(...values, scanLimit + 1);
      const rawTruncated = rows.length > scanLimit;
      const slicedRaw = rows.slice(0, scanLimit);
      if (reversed) slicedRaw.reverse();
      const rawEvents = slicedRaw.map((row) => {
        const event = eventSchema.parse(JSON.parse(String(row.body)));
        return { sequence: Number(row.sequence), event: options.compact
          ? LIFECYCLE_REPROJECT_TYPES.has(event.type) ? compactPublicEvent(publicEvent(event)) : event : publicEvent(event) };
      });
      const folded = foldExcludedToolEvents(rawEvents);
      const selected = reversed ? folded.slice(-limit) : folded.slice(0, limit);
      const events = selected.map((item) => item.stored);
      const oldestCursor = events[0]?.sequence ?? null;
      const hasEarlierFrom = filter ? "event_projection p JOIN events e ON e.sequence=p.sequence" : "event_projection p";
      const hasEarlier = reversed ? (folded.length > limit || rawTruncated) : oldestCursor !== null &&
        Boolean(this.db.prepare(`SELECT 1 FROM ${hasEarlierFrom} WHERE ${sql} AND p.sequence<=? AND p.sequence<? LIMIT 1`).get(...scopeValues, upper, oldestCursor));
      return {
        events, cursor: selected.at(-1)?.endSequence ?? options.after ?? 0,
        oldestCursor, hasEarlier, hasMore: !reversed && (folded.length > limit || rawTruncated),
        highWatermark: upper,
      };
    }
    const rows = this.db.prepare(`SELECT p.sequence,${bodyColumn} AS body FROM event_projection p JOIN events e ON e.sequence=p.sequence WHERE ${sql} AND p.sequence<=?${boundary} ORDER BY p.sequence ${reversed ? "DESC" : "ASC"} LIMIT ?`)
      .all(...values, limit + 1);
    const selected = rows.slice(0, limit);
    if (reversed) selected.reverse();
    const events = selected.map((row) => {
      const event = eventSchema.parse(JSON.parse(String(row.body)));
      return { sequence: Number(row.sequence), event: options.compact
        ? LIFECYCLE_REPROJECT_TYPES.has(event.type) ? compactPublicEvent(publicEvent(event)) : event : publicEvent(event) };
    });
    const oldestCursor = events[0]?.sequence ?? null;
    const hasEarlierFrom = filter ? "event_projection p JOIN events e ON e.sequence=p.sequence" : "event_projection p";
    const hasEarlier = reversed ? rows.length > limit : oldestCursor !== null &&
      Boolean(this.db.prepare(`SELECT 1 FROM ${hasEarlierFrom} WHERE ${sql} AND p.sequence<=? AND p.sequence<? LIMIT 1`).get(...scopeValues, upper, oldestCursor));
    return {
      events, cursor: events.at(-1)?.sequence ?? options.after ?? 0,
      oldestCursor, hasEarlier, hasMore: !reversed && rows.length > limit,
      highWatermark: upper,
    };
  }

  userMessages(sessionId: string, options: Omit<HistoryOptions, "view" | "compact" | "visible"> = {}): UserMessagesPage {
    const page = this.history(sessionId, { ...options, view: "user", visible: true, compact: true });
    return {
      messages: page.events.map(({ sequence, event }) => ({
        sequence, id: event.id, sessionId: event.sessionId, generation: event.generation,
        timestamp: event.timestamp, ...navigationPreview(event.data, messageText(event.data)),
      })).filter(message => message.preview.length > 0 || message.imageIndices?.length),
      cursor: page.cursor,
      oldestCursor: page.oldestCursor,
      hasEarlier: page.hasEarlier,
      hasMore: page.hasMore,
      highWatermark: page.highWatermark,
    };
  }

  search(sessionId: string, options: SearchOptions): HistoryPage {
    this.requireHistory();
    const limit = options.limit ?? 100;
    const q = options.q.trim();
    const tail = options.tail === true || (options.tail === undefined && options.after === undefined && options.before === undefined);
    const reversed = tail || options.before !== undefined;
    const scope = this.projectionScope(sessionId, {
      ...(options.generation === undefined ? {} : { generation: options.generation }),
      visible: true,
    });
    const upper = this.capturedHighWatermark(scope, options.snapshot);
    const boundary = options.before !== undefined ? " AND p.sequence<?" : tail ? "" : " AND p.sequence>?";
    const boundaryValue = options.before ?? options.after ?? 0;
    const lower = q.toLocaleLowerCase();
    const rows = shouldUseFts(lower)
      ? this.searchRowsWithFts(lower, scope, upper, boundary, boundaryValue, tail, reversed, limit)
      : this.db.prepare(`SELECT p.sequence,p.compact_body AS body FROM event_projection p
        WHERE instr(p.search_text, ?) > 0 AND ${scope.sql} AND p.sequence<=?${boundary}
        ORDER BY p.sequence ${reversed ? "DESC" : "ASC"} LIMIT ?`)
        .all(...searchBoundaryValues(lower, scope.values, upper, boundaryValue, tail), limit + 1);
    const selected = rows.slice(0, limit);
    if (reversed) selected.reverse();
    const original = this.db.prepare("SELECT body FROM events WHERE sequence=?");
    const events = selected.map((row) => {
      const event = eventSchema.parse(JSON.parse(String(row.body)));
      const data = event.data;
      let text = [data.content, data.toolName, data.argumentsPreview, data.outputPreview, data.errorPreview]
        .find((value): value is string => typeof value === "string" && value.toLocaleLowerCase().includes(lower));
      if (text === undefined) {
        const source = original.get(Number(row.sequence));
        if (!source) throw new Error("Search result references a missing event");
        text = projectEvent(eventSchema.parse(JSON.parse(String(source.body)))).publicText;
      }
      return {
        sequence: Number(row.sequence),
        event: addSearchPreview(event, text, lower),
      };
    });
    const oldestCursor = events[0]?.sequence ?? null;
    const earlier = !reversed && oldestCursor !== null && (options.after ?? 0) > 0
      ? this.hasSearchMatchBefore(scope, upper, q, oldestCursor)
      : false;
    return {
      events,
      cursor: events.at(-1)?.sequence ?? options.after ?? 0,
      oldestCursor,
      hasEarlier: reversed ? rows.length > limit : earlier,
      hasMore: !reversed && rows.length > limit,
      highWatermark: upper,
    };
  }

  sync(sessionId: string, options: SyncOptions): SyncPage {
    const limit = options.limit ?? 200;
    const generationOption = options.generation === undefined ? {} : { generation: options.generation };
    const scope = this.projectionScope(sessionId, { ...generationOption, visible: true });
    const highWatermark = this.capturedHighWatermark(scope, undefined);
    const events = this.history(sessionId, {
      after: options.after,
      ...(options.tail ? { tail: true } : {}),
      limit,
      visible: true,
      compact: true,
      snapshot: highWatermark,
      ...(options.excludeSubagents ? { excludeSubagents: true } : {}),
      ...(options.excludeTools ? { excludeTools: true } : {}),
      ...generationOption,
    });
    const users = this.userMessages(sessionId, {
      after: options.usersAfter,
      ...(options.tail ? { tail: true } : {}),
      limit,
      snapshot: highWatermark,
      ...generationOption,
    });
    const search = options.q?.trim()
      ? this.search(sessionId, {
        q: options.q,
        after: options.searchAfter ?? 0,
        limit,
        snapshot: highWatermark,
        ...generationOption,
      })
      : undefined;
    return { events, users, ...(search ? { search } : {}), highWatermark };
  }

  publicEvent(sessionId: string, eventId: string): StoredEvent | undefined {
    this.requireHistory();
    const row = this.db.prepare("SELECT sequence,body FROM events WHERE session_id=? AND id=?").get(sessionId, eventId);
    return row ? { sequence: Number(row.sequence), event: publicEvent(eventSchema.parse(JSON.parse(String(row.body)))) } : undefined;
  }

  toolDetails(sessionId: string, toolCallId: string, options: { generation?: string; agentId?: string } = {}): ToolDetailsLookup {
    this.requireHistory();
    const scope = ["session_id=?", "tool_call_id=?"];
    const values: (string | number)[] = [sessionId, toolCallId];
    if (options.generation !== undefined) { scope.push("generation=?"); values.push(options.generation); }
    if (options.agentId !== undefined) { scope.push("agent_id=?"); values.push(options.agentId); }
    const mergeGenerations = options.generation === undefined && this.getSession(sessionId)?.adapter === "extension";
    const groups = new Map<string, { generation: string; lastSequence: number; tool: ToolDetails }>();
    for (const row of this.db.prepare(`SELECT p.sequence,p.generation,e.body FROM event_projection p INDEXED BY event_projection_tool JOIN events e ON e.sequence=p.sequence WHERE ${scope.map((clause) => `p.${clause}`).join(" AND ")} ORDER BY p.sequence`).all(...values)) {
      const projection = projectEvent(eventSchema.parse(JSON.parse(String(row.body))));
      if (!projection.toolDetails) continue;
      const agentId = projection.toolDetails.agentId ?? "";
      const key = JSON.stringify([mergeGenerations ? null : String(row.generation), agentId]);
      const current = groups.get(key);
      groups.set(key, {
        generation: String(row.generation),
        lastSequence: Number(row.sequence),
        tool: mergeToolDetails(current?.tool ?? null, projection.toolDetails),
      });
    }
    const candidates = [...groups.values()].sort((left, right) => right.lastSequence - left.lastSequence);
    const roots = candidates.filter((candidate) => !candidate.tool.agentId);
    if (options.agentId === undefined && !roots.length && new Set(candidates.map((candidate) => candidate.tool.agentId)).size > 1) return { status: "missing" };
    let selected = roots[0] ?? candidates[0];
    const cacheScope = [...scope];
    const cacheValues = [...values];
    if (options.agentId === undefined && selected) {
      cacheScope.push("agent_id=?");
      cacheValues.push(selected.tool.agentId ?? "");
    }
    const cache = this.db.prepare(`SELECT generation,last_sequence,details_body FROM tool_details WHERE ${cacheScope.join(" AND ")} ORDER BY (agent_id='') DESC,last_sequence DESC LIMIT 1`).get(...cacheValues);
    if (cache) {
      const cached = {
        generation: String(cache.generation),
        lastSequence: Number(cache.last_sequence),
        tool: toolDetailsSchema.parse(JSON.parse(String(cache.details_body))),
      };
      selected = selected && (mergeGenerations || selected.generation === cached.generation) && (selected.tool.agentId ?? "") === (cached.tool.agentId ?? "")
        ? { generation: selected.generation, lastSequence: Math.max(selected.lastSequence, cached.lastSequence), tool: mergeToolDetails(selected.tool, cached.tool) }
        : selected && selected.lastSequence > cached.lastSequence ? selected : cached;
    }
    if (!selected) return { status: "missing" };
    return { status: "found", stored: { tool: selected.tool, generation: selected.generation, hasRecordedContent: hasRecordedToolContent(selected.tool) } };
  }

  cacheToolDetails(sessionId: string, generation: string, details: ToolDetails): StoredToolDetails {
    this.requireHistory();
    const current = this.toolDetails(sessionId, details.toolCallId, {
      generation,
      ...(details.agentId === undefined ? {} : { agentId: details.agentId }),
    }).stored?.tool ?? null;
    const merged = mergeToolDetails(current, { ...details, recovered: true });
    const agentId = merged.agentId ?? "";
    const row = this.db.prepare("SELECT first_sequence,last_sequence FROM tool_details WHERE session_id=? AND generation=? AND tool_call_id=? AND agent_id=?")
      .get(sessionId, generation, merged.toolCallId, agentId);
    const first = row ? Number(row.first_sequence) : 0;
    const last = row ? Number(row.last_sequence) : 0;
    this.db.prepare(`INSERT INTO tool_details(session_id,generation,tool_call_id,agent_id,first_sequence,last_sequence,details_body,updated_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id,generation,tool_call_id,agent_id) DO UPDATE SET
        first_sequence=excluded.first_sequence, last_sequence=excluded.last_sequence,
        details_body=excluded.details_body, updated_at=excluded.updated_at`)
      .run(sessionId, generation, merged.toolCallId, agentId, first, last, JSON.stringify(merged), new Date().toISOString());
    if (hasRecordedToolContent(merged) &&
        !isDeepStrictEqual({ ...current, recovered: undefined }, { ...merged, recovered: undefined })) {
      this.changed({ type: "events", sessionId });
    }
    return { tool: merged, generation, hasRecordedContent: hasRecordedToolContent(merged) };
  }

  private ensureProjectionVersion(): void {
    const row = this.db.prepare("SELECT value FROM store_meta WHERE key='event_projection_version'").get();
    const version = String(row?.value ?? "");
    if (version === this.projectionVersion) return;
    const searchSchema = String(this.db.prepare("SELECT sql FROM sqlite_master WHERE name='event_search'").get()?.sql ?? "");
    // Compatible projection upgrades must not rebuild the potentially very large terminal FTS index.
    if (["7", "8"].includes(version) && /\bfts5\s*\(/i.test(searchSchema) &&
        /\bcontent\s*=\s*''/i.test(searchSchema) && /\btokenize\s*=\s*'trigram'/i.test(searchSchema)) {
      this.upgradeCompatibleProjections();
      return;
    }
    this.db.exec(`
      DROP TABLE IF EXISTS event_search;
      DROP TABLE IF EXISTS event_search_grams;
      DROP TABLE IF EXISTS event_search_gram_stats;
      DROP TABLE IF EXISTS event_search_terms;
      DROP TABLE IF EXISTS event_search_term_stats;
      CREATE VIRTUAL TABLE event_search USING fts5(search_text, content='', tokenize='trigram');
      DELETE FROM event_projection;
      INSERT INTO store_meta(key,value) VALUES('event_projection_version','${this.projectionVersion}')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value;
    `);
  }

  private upgradeCompatibleProjections(): void {
    const page = this.db.prepare(`SELECT p.sequence,p.search_text,e.body FROM event_projection p
      JOIN events e ON e.sequence=p.sequence
      WHERE p.sequence>? AND p.type<>'terminal.snapshot' ORDER BY p.sequence LIMIT 200`);
    const writer = this.projectionWriter();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let cursor = 0;
      for (;;) {
        const rows = page.all(cursor);
        if (!rows.length) break;
        for (const row of rows) {
          cursor = Number(row.sequence);
          this.projectStoredEvent(cursor, eventSchema.parse(JSON.parse(String(row.body))), writer, String(row.search_text));
        }
      }
      this.db.prepare("UPDATE store_meta SET value=? WHERE key='event_projection_version'").run(this.projectionVersion);
      this.db.prepare("INSERT INTO store_meta(key,value) VALUES('event_agent_metadata_version', '1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private backfillProjections(): void {
    const sessions = this.db.prepare("SELECT DISTINCT session_id FROM events INDEXED BY events_session");
    const page = this.db.prepare(`SELECT e.sequence FROM events e INDEXED BY events_session
      LEFT JOIN event_projection p INDEXED BY event_projection_session
        ON p.session_id=e.session_id AND p.sequence=e.sequence
      WHERE e.session_id=? AND e.sequence>? AND p.sequence IS NULL ORDER BY e.sequence LIMIT 200`);
    const event = this.db.prepare("SELECT body FROM events WHERE sequence=?");
    const writer = this.projectionWriter();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Covering indexes check complete journals without reading large recorded bodies.
      for (const session of sessions.all()) {
        let cursor = 0;
        for (;;) {
          const rows = page.all(String(session.session_id), cursor);
          if (!rows.length) break;
          for (const row of rows) {
            cursor = Number(row.sequence);
            const stored = event.get(cursor);
            if (!stored) throw new Error("Event disappeared during projection backfill");
            this.projectStoredEvent(cursor, eventSchema.parse(JSON.parse(String(stored.body))), writer);
          }
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private backfillAgentMetadata(): void {
    const key = "event_agent_metadata_version";
    if (this.db.prepare("SELECT value FROM store_meta WHERE key=?").get(key)?.value === "1") return;
    const page = this.db.prepare(`SELECT p.sequence,e.body FROM event_projection p
      JOIN events e ON e.sequence=p.sequence
      WHERE p.sequence>? AND p.type<>'terminal.snapshot' ORDER BY p.sequence LIMIT 200`);
    const update = this.db.prepare("UPDATE event_projection SET compact_body=? WHERE sequence=?");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let cursor = 0;
      for (;;) {
        const rows = page.all(cursor);
        if (!rows.length) break;
        for (const row of rows) {
          cursor = Number(row.sequence);
          const event = publicEvent(eventSchema.parse(JSON.parse(String(row.body))));
          update.run(JSON.stringify(compactPublicEvent(event)), cursor);
        }
      }
      this.db.prepare("INSERT INTO store_meta(key,value) VALUES(?, '1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private projectionWriter(): ProjectionWriter {
    return {
      insertProjection: this.db.prepare(`INSERT INTO event_projection(
          sequence,id,session_id,generation,type,timestamp,visible,category,is_user_index,
          public_text,search_text,search_indexed,compact_body,tool_call_id,tool_name,agent_id,parent_tool_call_id,
          status,success,started_at,ended_at,has_tool_details
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(sequence) DO UPDATE SET
          id=excluded.id, session_id=excluded.session_id, generation=excluded.generation, type=excluded.type,
          timestamp=excluded.timestamp, visible=excluded.visible, category=excluded.category,
          is_user_index=excluded.is_user_index, public_text=excluded.public_text,
          search_text=excluded.search_text, search_indexed=excluded.search_indexed,
          compact_body=excluded.compact_body,
          tool_call_id=excluded.tool_call_id, tool_name=excluded.tool_name, agent_id=excluded.agent_id,
          parent_tool_call_id=excluded.parent_tool_call_id, status=excluded.status,
          success=excluded.success, started_at=excluded.started_at, ended_at=excluded.ended_at,
          has_tool_details=excluded.has_tool_details`),
      insertSearch: this.db.prepare("INSERT INTO event_search(rowid,search_text) VALUES(?,?)"),
    };
  }

  private projectStoredEvent(sequence: number, event: BridgeEvent, writer: ProjectionWriter, previousSearchText?: string): void {
    const projection = projectEvent(event);
    writer.insertProjection
      .run(
        sequence, projection.event.id, projection.event.sessionId, projection.event.generation, projection.event.type,
        projection.event.timestamp, bool(projection.visible), projection.category, bool(projection.isUserIndex),
        preview(projection.publicText), projection.searchText, bool(projection.searchText.length > 0), JSON.stringify(projection.compactEvent),
        projection.toolCallId, projection.toolName, projection.agentId, projection.parentToolCallId,
        projection.status, nullableBool(projection.success), projection.startedAt, projection.endedAt,
        bool(projection.hasToolDetails),
      );
    if (previousSearchText !== undefined && previousSearchText !== projection.searchText && previousSearchText.length > 0) {
      this.db.prepare("INSERT INTO event_search(event_search,rowid,search_text) VALUES('delete',?,?)").run(sequence, previousSearchText);
    }
    if (projection.searchText.length > 0 && previousSearchText !== projection.searchText) writer.insertSearch.run(sequence, projection.searchText);
  }

  private subagentSqlScope(
    options: Pick<HistoryOptions, "excludeSubagents" | "excludeTools" | "agentId" | "parentToolCallId">,
  ): { sql: string; values: (string | number)[] } | undefined {
    const clauses: string[] = [];
    const values: (string | number)[] = [];
    if (options.excludeTools) {
      clauses.push("p.type NOT IN ('tool.execution_start','tool.execution_complete')");
    }
    const agentExpr = "CASE WHEN json_type(e.body, '$.data.agentId')='text' THEN json_extract(e.body, '$.data.agentId') ELSE '' END";
    const parentCallExpr = "CASE WHEN json_type(e.body, '$.data.parentToolCallId')='text' THEN json_extract(e.body, '$.data.parentToolCallId') ELSE '' END";
    const parentIdExpr = "CASE WHEN json_type(e.body, '$.data.parentId')='text' THEN json_extract(e.body, '$.data.parentId') ELSE '' END";
    if (options.excludeSubagents) {
      clauses.push(`(p.type LIKE 'subagent.%' OR (TRIM(${agentExpr})='' AND TRIM(${parentCallExpr})=''))`);
    } else {
      const agentId = typeof options.agentId === "string" && options.agentId.trim() ? options.agentId : undefined;
      const parentToolCallId = typeof options.parentToolCallId === "string" && options.parentToolCallId.trim() ? options.parentToolCallId : undefined;
      if (agentId || parentToolCallId) {
        const branches: string[] = [];
        if (agentId) {
          branches.push(`(p.type LIKE 'subagent.%' AND ${parentIdExpr}=? AND ${agentExpr}<>?)`);
          values.push(agentId, agentId);
          branches.push(`(p.type NOT LIKE 'subagent.%' AND ${agentExpr}=?)`);
          values.push(agentId);
        }
        if (parentToolCallId) {
          branches.push(`(p.type NOT LIKE 'subagent.%' AND TRIM(${agentExpr})='' AND ${parentCallExpr}=?)`);
          values.push(parentToolCallId);
        }
        clauses.push(`(${branches.join(" OR ")})`);
      }
    }
    return clauses.length ? { sql: clauses.join(" AND "), values } : undefined;
  }

  private projectionScope(sessionId: string, options: Pick<HistoryOptions, "generation" | "view" | "visible">): { sql: string; values: (string | number)[] } {
    const clauses = ["p.session_id=?"];
    const values: (string | number)[] = [sessionId];
    if (options.generation !== undefined) { clauses.push("p.generation=?"); values.push(options.generation); }
    if (options.view === "conversation") clauses.push("p.category='conversation'");
    else if (options.view === "activity") clauses.push("p.category='activity'");
    else if (options.view === "terminal") clauses.push("p.category='terminal'");
    else if (options.view === "user") clauses.push("p.is_user_index=1");
    if (options.visible) clauses.push("p.visible=1");
    return { sql: clauses.join(" AND "), values };
  }

  private capturedHighWatermark(scope: { sql: string; values: (string | number)[] }, snapshot: number | undefined): number {
    const row = snapshot === undefined
      ? this.db.prepare(`SELECT COALESCE(MAX(p.sequence),0) AS high FROM event_projection p WHERE ${scope.sql}`).get(...scope.values)
      : this.db.prepare(`SELECT COALESCE(MAX(p.sequence),0) AS high FROM event_projection p WHERE ${scope.sql} AND p.sequence<=?`).get(...scope.values, snapshot);
    return Number(row?.high ?? 0);
  }

  private hasSearchMatchBefore(scope: { sql: string; values: (string | number)[] }, upper: number, q: string, before: number): boolean {
    const lower = q.trim().toLocaleLowerCase();
    if (shouldUseFts(lower)) {
      return this.searchRowsWithFts(lower, scope, upper, " AND p.sequence<?", before, false, false, 1).length > 0;
    }
    return Boolean(this.db.prepare(`SELECT 1 FROM event_projection p
      WHERE instr(p.search_text, ?) > 0 AND ${scope.sql} AND p.sequence<=? AND p.sequence<? LIMIT 1`)
      .get(lower, ...scope.values, upper, before));
  }

  private searchRowsWithFts(lower: string, scope: { sql: string; values: (string | number)[] }, upper: number, boundary: string, boundaryValue: number, tail: boolean, reversed: boolean, limit: number): SearchRow[] {
    const boundaryValues = boundary ? [boundaryValue] : [];
    return this.db.prepare(`SELECT p.sequence,p.compact_body AS body
      FROM event_search s CROSS JOIN event_projection p
      WHERE s.search_text MATCH ? AND p.sequence=s.rowid AND instr(p.search_text, ?) > 0
        AND ${scope.sql} AND p.sequence<=?${boundary}
      ORDER BY p.sequence ${reversed ? "DESC" : "ASC"} LIMIT ?`)
      .all(ftsPhrase(lower), lower, ...scope.values, upper, ...(tail ? [] : boundaryValues), limit + 1);
  }

  pendingEvents(limit = 200): BridgeEvent[] {
    if (this.options.history === false) return [];
    return this.db.prepare(`SELECT e.body FROM events e INDEXED BY events_pending
      JOIN event_projection p ON p.sequence=e.sequence
      WHERE e.delivered=0 AND p.type<>'terminal.snapshot' ORDER BY e.sequence LIMIT ?`)
      .all(limit).map((row) => eventSchema.parse(JSON.parse(String(row.body))));
  }

  acknowledge(id: string): void {
    if (this.options.history === false) return;
    this.db.prepare("UPDATE events SET delivered=1 WHERE id=?").run(id);
  }

  command(id: string): StoredCommand | undefined {
    const row = this.statement("SELECT body,result,fingerprint FROM commands WHERE id=?").get(id);
    if (!row) return undefined;
    const result = resultSchema.parse(JSON.parse(String(row.result)));
    const body: unknown = JSON.parse(String(row.body));
    const pendingCommand = result.status === "queued" ? commandSchema.parse(body) : undefined;
    return {
      command: pendingCommand ? commandMetadata(pendingCommand) : commandMetadataSchema.parse(body),
      ...(pendingCommand ? { pendingCommand } : {}),
      result, fingerprint: String(row.fingerprint),
    };
  }

  /** Read durable receipt metadata without revalidating or returning queued input. */
  commandReceipt(id: string): Omit<StoredCommand, "pendingCommand"> | undefined {
    const row = this.statement(`SELECT json_extract(body,'$.id','$.sessionId','$.generation','$.kind','$.mode') AS metadata,
      json_type(body,'$.mode') AS modeType,result,fingerprint FROM commands WHERE id=?`).get(id);
    if (!row) return undefined;
    const [commandId, sessionId, generation, kind, mode]: unknown[] = JSON.parse(String(row.metadata));
    return {
      command: commandMetadataSchema.parse({ id: commandId, sessionId, generation, kind,
        ...(row.modeType === null ? {} : { mode }) }),
      result: resultSchema.parse(JSON.parse(String(row.result))),
      fingerprint: String(row.fingerprint),
    };
  }

  pendingPayloadBytes(): number {
    const row = this.statement("SELECT COALESCE(SUM(length(CAST(body AS BLOB))), 0) AS bytes FROM commands WHERE json_extract(result,'$.status')='queued'").get();
    return Number(row?.bytes ?? 0);
  }

  pendingTeams() {
    this.run("DELETE FROM teams_pending WHERE expires<=? OR EXISTS (SELECT 1 FROM commands WHERE commands.id=teams_pending.id)", Date.now());
    return this.statement("SELECT body FROM teams_pending ORDER BY rowid LIMIT 64").all()
      .map(row => bridgePendingSchema.parse(JSON.parse(String(row.body))));
  }
  enqueueTeams(input: BridgePending, beforeCommit?: () => void): BridgePending | "duplicate" | "full" {
    const pending = bridgePendingSchema.parse(input);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const claimed = this.statement("SELECT 1 FROM commands WHERE id=?").get(pending.id);
      const existing = this.statement("SELECT body FROM teams_pending WHERE id=?").get(pending.id);
      let result: BridgePending | "duplicate" | "full";
      if (claimed) result = "duplicate";
      else if (existing) result = bridgePendingSchema.parse(JSON.parse(String(existing.body)));
      else if (Number(this.statement("SELECT count(*) AS n FROM teams_pending").get()!.n) >= 64) result = "full";
      else {
        this.run("INSERT INTO teams_pending(id,expires,body) VALUES(?,?,?)", pending.id, pending.expires, JSON.stringify(pending));
        result = pending;
      }
      beforeCommit?.();
      this.db.exec("COMMIT");
      return result;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  finishTeams(id: string) { this.run("DELETE FROM teams_pending WHERE id=?", id); }

  connectionDelivery(id: string): { fingerprint: string; receipt: ConnectionDelivery } | undefined {
    const row = this.statement("SELECT fingerprint,receipt FROM connection_deliveries WHERE id=?").get(id);
    return row ? { fingerprint: String(row.fingerprint), receipt: connectionDeliverySchema.parse(JSON.parse(String(row.receipt))) } : undefined;
  }

  // A Mod instance can reconnect under a new generation. Either identity is
  // single-use; NULL serials keep UUID-only clients independent of one another.
  claimPermission(sessionId: string, instance: string, requestId: string, serial?: number): boolean {
    const digest = (value: string | number) => createHash("sha256")
      .update(JSON.stringify([sessionId, instance.toLowerCase(), value])).digest();
    return this.run("INSERT INTO permission_claims(request_hash,serial_hash) VALUES(?,?) ON CONFLICT DO NOTHING",
      digest(requestId.toLowerCase()), serial === undefined ? null : digest(serial)).changes === 1;
  }

  claimConnectionDelivery(fingerprint: string, receipt: ConnectionDelivery, beforeCommit?: () => void): boolean {
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("Invalid connection delivery fingerprint");
    const parsed = connectionDeliverySchema.parse(receipt);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const created = this.run("INSERT OR IGNORE INTO connection_deliveries(id,fingerprint,receipt) VALUES(?,?,?)",
        parsed.id, fingerprint, JSON.stringify(parsed)).changes === 1;
      beforeCommit?.();
      this.db.exec("COMMIT");
      return created;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  settleConnectionDelivery(receipt: ConnectionDelivery): void {
    const parsed = connectionDeliverySchema.parse(receipt), previous = this.connectionDelivery(parsed.id)?.receipt;
    if (!previous || previous.connector !== parsed.connector || previous.target !== parsed.target ||
        previous.connectionRevision !== parsed.connectionRevision || previous.createdAt !== parsed.createdAt) {
      throw new Error("Connection delivery receipt identity changed");
    }
    if (previous.status === "sent") return;
    this.run("UPDATE connection_deliveries SET receipt=? WHERE id=?", JSON.stringify(parsed), parsed.id);
  }

  addCommand(command: Command, result: CommandResult): void {
    const row = compactCommandRow(command, result);
    this.run("INSERT INTO commands(id,body,result,fingerprint) VALUES(?,?,?,?)", command.id, row.body, row.result, row.fingerprint);
    this.changed({ type: "commands" });
  }

  claimCommand(command: Command, result: CommandResult, beforeCommit?: () => void): CommandClaim {
    const row = compactCommandRow(command, result);
    this.db.exec("BEGIN IMMEDIATE");
    let existing: CommandResult | undefined;
    try {
      const saved = this.statement("SELECT result,fingerprint FROM commands WHERE id=?").get(command.id);
      existing = saved ? resultSchema.parse(JSON.parse(String(saved.result))) : undefined;
      if (saved && String(saved.fingerprint) !== row.fingerprint) throw new CommandConflictError("Command ID was already used with different content");
      if (!existing && result.status === "queued" && command.kind === "prompt" && command.attachments?.length &&
          this.pendingPayloadBytes() + Buffer.byteLength(row.body) > MAX_PENDING_INPUT_BYTES) {
        throw new PendingInputError("Too much input is awaiting delivery. Wait before sending more images.");
      }
      if (!existing) this.run("INSERT INTO commands(id,body,result,fingerprint) VALUES(?,?,?,?)", command.id, row.body, row.result, row.fingerprint);
      beforeCommit?.();
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    if (!existing) this.changed({ type: "commands" });
    return { created: !existing, result: existing ?? result };
  }

  /** Reuse durable input validation; status updates only need canonical metadata. */
  setResult(result: CommandResult, notify = true): boolean {
    result = resultSchema.parse(result);
    const saved = this.commandReceipt(result.commandId);
    if (!saved) return false;
    const { result: current, command: metadata } = saved;
    if (result.sessionId !== metadata.sessionId || result.generation !== metadata.generation) {
      throw new CommandConflictError("Command result target mismatch");
    }
    if (current.status !== "queued" && result.status === "queued") return false;
    if (current.status === "completed" && result.status !== "completed") return false;
    if (current.status === "accepted" && result.status === "delivery_unknown") return false;
    if (isDeepStrictEqual(current, result)) return true;
    const updated = this.run("UPDATE commands SET result=?,body=CASE WHEN ?='queued' THEN body ELSE ? END WHERE id=?",
      JSON.stringify(result), result.status, JSON.stringify(metadata), result.commandId).changes === 1;
    if (updated && notify) this.changed({ type: "commands" });
    return updated;
  }

  /** Commit adjacent receipt updates together without batching claims or crossing deadlines. */
  setResults(writes: readonly ResultWrite[]): ResultWriteOutcome[] {
    if (!writes.length || writes.length > 256 || Buffer.byteLength(JSON.stringify(writes)) > 1024 * 1024) throw new Error("Invalid receipt batch size");
    const counter = this.statement("SELECT total_changes() AS count");
    const before = counter.get()!.count, outcomes: ResultWriteOutcome[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const write of writes) {
        if (Date.now() >= write.deadline) { outcomes.push({ id: write.id, expired: true }); continue; }
        try { outcomes.push({ id: write.id, result: this.setResult(write.result, false) }); }
        catch (error) {
          if (!(error instanceof CommandConflictError) && !(error instanceof ZodError)) throw error;
          console.error("[erga-store] receipt update failed:", error instanceof Error ? error.name : "unknown error");
          outcomes.push({ id: write.id, error: { status: 503, message: "Receipt persistence failed. Check disk health; nothing was resent." } });
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); }
      catch (rollbackError) { console.error("[erga-store] receipt batch rollback failed:", rollbackError); }
      throw error;
    }
    if (counter.get()!.count !== before) this.changed({ type: "commands" });
    return outcomes;
  }

  markUnconfirmed(sessionIds: ReadonlySet<string>, reason: string): CommandResult[] {
    const results: CommandResult[] = [];
    for (const row of this.db.prepare("SELECT result FROM commands WHERE json_extract(result,'$.status')='queued'").iterate()) {
      const result = resultSchema.parse(JSON.parse(String(row.result)));
      if (result.status === "queued" && sessionIds.has(result.sessionId)) {
        const unknown = { ...result, status: "delivery_unknown" as const, error: reason };
        this.setResult(unknown);
        results.push(unknown);
      }
    }
    return results;
  }

  results(): CommandResult[] {
    return this.db.prepare("SELECT result FROM commands").all()
      .map((row) => resultSchema.parse(JSON.parse(String(row.result))))
      .filter((result) => result.status !== "queued");
  }

  resultPage(after: string): ResultPage {
    const results: CommandResult[] = [];
    let bytes = 0, next: string | undefined;
    for (const row of this.statement("SELECT id,result FROM commands WHERE id>? AND json_extract(result,'$.status')<>'queued' ORDER BY id LIMIT 129").iterate(after)) {
      const result = resultSchema.parse(JSON.parse(String(row.result))), size = Buffer.byteLength(JSON.stringify(result));
      if (results.length >= 128 || bytes + size > 1024 * 1024) { next = results.at(-1)!.commandId; break; }
      results.push(result); bytes += size;
    }
    return { results, ...(next ? { next } : {}) };
  }

  saveBrowserSession(sessionHash: string, credentialFingerprint: string, expiresAt: string): void {
    this.pruneExpiredBrowserSessions();
    this.run("INSERT INTO browser_sessions VALUES (?, ?, ?) ON CONFLICT(session_hash) DO UPDATE SET credential_fingerprint=excluded.credential_fingerprint, expires_at=excluded.expires_at",
      sessionHash, credentialFingerprint, expiresAt);
  }

  validBrowserSession(sessionHash: string, credentialFingerprint: string, now = new Date()): BrowserSession | undefined {
    const row = this.db.prepare("SELECT session_hash,credential_fingerprint,expires_at FROM browser_sessions WHERE session_hash=?")
      .get(sessionHash);
    if (!row) return undefined;
    const session = {
      sessionHash: String(row.session_hash),
      credentialFingerprint: String(row.credential_fingerprint),
      expiresAt: String(row.expires_at),
    };
    if (session.credentialFingerprint !== credentialFingerprint) return undefined;
    if (Date.parse(session.expiresAt) <= now.getTime()) {
      this.revokeBrowserSession(sessionHash);
      return undefined;
    }
    return session;
  }

  revokeBrowserSession(sessionHash: string): void {
    this.run("DELETE FROM browser_sessions WHERE session_hash=?", sessionHash);
  }

  pruneExpiredBrowserSessions(now = new Date()): void {
    this.run("DELETE FROM browser_sessions WHERE expires_at<=?", now.toISOString());
  }

  recoverPending(): void {
    for (const row of this.db.prepare("SELECT result FROM commands WHERE json_extract(result,'$.status')='queued'").iterate()) {
      const result = resultSchema.parse(JSON.parse(String(row.result)));
      if (result.status === "queued") {
        this.setResult({ ...result, status: "delivery_unknown", error: "Bridge restarted before delivery was confirmed. The command was not retried." });
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.changeListeners.clear();
    this.db.close();
  }
}

function bool(value: boolean): number {
  return value ? 1 : 0;
}

function nullableBool(value: boolean | null): number | null {
  if (value === null) return null;
  return value ? 1 : 0;
}

function searchBoundaryValues(lower: string, scopeValues: (string | number)[], upper: number, boundaryValue: number, tail: boolean): (string | number)[] {
  return tail ? [lower, ...scopeValues, upper] : [lower, ...scopeValues, upper, boundaryValue];
}

function shouldUseFts(value: string): boolean {
  if ([...value].length < 3 || value.includes("\0")) return false;
  if (/^[\p{L}_]+$/u.test(value)) return false;
  return true;
}

function ftsPhrase(value: string): string {
  return `"${value.replaceAll("\"", "\"\"")}"`;
}

function addSearchPreview(event: BridgeEvent, searchText: string, query: string): BridgeEvent {
  const folded = searchText.toLocaleLowerCase();
  const index = folded.indexOf(query);
  if (index === -1) return event;
  const originalOffset = (offset: number): number => {
    if (folded.length === searchText.length) return offset;
    let low = 0, high = searchText.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (searchText.slice(0, middle).toLocaleLowerCase().length < offset) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const radius = 120;
  const start = Math.max(0, originalOffset(index) - radius);
  const end = Math.min(searchText.length, originalOffset(index + query.length) + radius);
  const snippet = `${start > 0 ? "..." : ""}${searchText.slice(start, end).replace(/\s+/g, " ").trim()}${end < searchText.length ? "..." : ""}`;
  if (!snippet) return event;
  return eventSchema.parse({ ...event, data: { ...event.data, searchPreview: snippet.slice(0, 260) } });
}
import { connectionDeliverySchema, type ConnectionDelivery } from "../protocol/connection-delivery.js";
import { bridgePendingSchema, type BridgePending } from "../protocol/teams-bridge.js";
