import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ZodType } from "zod";
import type { Session } from "../protocol.js";
import { focusConfigSchema, focusDocSchema, focusOpsSchema, focusProposeSchema, focusRequestSchema,
  type FocusBinding, type FocusConfig, type FocusDoc, type FocusOps, type FocusPropose, type FocusRequest } from "../protocol/focus-protocol.js";
import { agentOperations, checkTree, conflict, emptyFocus, FocusError, normalizeFocus, ownerOperation, pruneResolvedProposals } from "./focus-domain.js";

export const FOCUS_TABLES = ["focus_state", "focus_receipts"] as const;
export const FOCUS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS focus_state (id INTEGER PRIMARY KEY CHECK(id=1), document TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS focus_receipts (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, revision INTEGER NOT NULL);
`;
export type FocusWrite =
  | { kind: "owner"; input: FocusOps }
  | { kind: "config"; input: FocusConfig }
  | { kind: "sync"; input: FocusRequest; binding: FocusBinding; cursors: FocusDoc["coordinator"]["sessionCursors"] }
  | { kind: "registered"; input: FocusRequest; binding: FocusBinding }
  | { kind: "failure"; input: FocusRequest; error: string; target: string }
  | { kind: "agent"; input: FocusPropose; binding: FocusBinding };
export interface FocusResult { doc: FocusDoc; applied: boolean }
export interface FocusAccess {
  get(): FocusDoc | Promise<FocusDoc>;
  write(action: FocusWrite): FocusResult | Promise<FocusResult>;
  replay(kind: "config" | "sync", input: FocusConfig | FocusRequest): FocusDoc | undefined | Promise<FocusDoc | undefined>;
}
const fingerprint = (kind: string, input: unknown, binding?: FocusBinding) =>
  createHash("sha256").update(JSON.stringify([kind, binding ?? null, input])).digest("hex");
function validate<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new FocusError(400, "Invalid Focus request.");
  return parsed.data;
}
/** One bounded, transactionally updated worker document. Receipts retain only fingerprints. */
export class FocusStore implements FocusAccess {
  constructor(private readonly db: DatabaseSync, private readonly session: (id: string) => Session | undefined,
    private readonly changed: () => void) {}
  get(): FocusDoc {
    const row = this.db.prepare("SELECT document FROM focus_state WHERE id=1").get();
    return row ? normalizeFocus(JSON.parse(String(row.document)) as Partial<FocusDoc>) : emptyFocus();
  }
  private live(b: FocusBinding) {
    const s = this.session(b.sessionId);
    if (!s?.connected || s.adapter !== "extension" || !s.capabilities.focusTools || s.generation !== b.generation)
      conflict("Coordinator session is offline, has changed generation, or lacks Focus tools.");
    return s;
  }
  private authorize(doc: FocusDoc, binding: FocusBinding) {
    const c = doc.coordinator;
    if (!c.enabled || c.sessionId !== binding.sessionId || c.generation !== binding.generation)
      throw new FocusError(403, "Only the bound Focus Coordinator may use this tool.");
    this.live(binding);
  }
  agentRead(binding: FocusBinding, check?: () => void) {
    const doc = this.get(); this.authorize(doc, binding); check?.(); return doc;
  }
  replay(kind: "sync" | "config", request: FocusRequest | FocusConfig) {
    const input = kind === "sync" ? validate(focusRequestSchema, request) : validate(focusConfigSchema, request);
    const receipt = this.db.prepare("SELECT fingerprint FROM focus_receipts WHERE request_id=?").get(input.requestId);
    if (!receipt) return undefined;
    if (receipt.fingerprint !== fingerprint(kind, input)) conflict("Focus request ID already used for a different request.");
    return this.get();
  }
  write(a: FocusWrite, check?: () => void): FocusResult {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      check?.();
      const doc = this.get(), c = doc.coordinator, now = new Date().toISOString();
      if (a.kind === "agent") this.authorize(doc, a.binding);
      const input = a.kind === "owner" ? validate(focusOpsSchema, a.input) : a.kind === "agent" ? validate(focusProposeSchema, a.input) :
        a.kind === "config" ? validate(focusConfigSchema, a.input) : validate(focusRequestSchema, a.input);
      const digest = fingerprint(a.kind, input, a.kind === "agent" ? a.binding : undefined);
      const receipt = this.db.prepare("SELECT fingerprint FROM focus_receipts WHERE request_id=?").get(input.requestId);
      if (receipt) {
        if (receipt.fingerprint !== digest) conflict("Focus request ID already used for a different request.");
        check?.(); this.db.exec("COMMIT"); return { doc, applied: false };
      }
      if (a.kind !== "failure" && input.baseRevision !== doc.revision) conflict("Focus changed. Refresh and review your edit before saving.");
      if (doc.revision >= 262144) throw new FocusError(429, "Focus revision limit reached.");
      doc.revision++;
      const known = (id: string) => Boolean(this.session(id));
      switch (a.kind) {
        case "owner":
          for (const op of (input as FocusOps).operations) ownerOperation(doc, op, now, known);
          checkTree(doc); break;
        case "agent": agentOperations(doc, input as FocusPropose, now, known); checkTree(doc); break;
        case "config": {
          const config = input as FocusConfig;
          if (config.action === "reset_sync") {
            c.syncing = false; delete c.batch; delete c.lastError; break;
          }
          if (config.action === "bind" && c.enabled && c.sessionId === config.sessionId && c.generation === config.generation) {
            this.live(config); break;
          }
          doc.coordinator = { ...emptyFocus().coordinator, pendingHumanChanges: c.pendingHumanChanges };
          if (config.action === "bind") {
            const s = this.live(config);
            Object.assign(doc.coordinator, { enabled: true, sessionId: s.id, generation: s.generation, machineId: s.machineId, cwd: s.cwd || undefined });
          } else if (config.action === "start") Object.assign(doc.coordinator, { enabled: true, machineId: config.machineId,
            cwd: config.cwd, sessionId: `${config.machineId}:extension:${randomUUID()}` });
          break;
        }
        case "registered":
          if (!c.enabled || c.generation || c.lastError || c.sessionId !== a.binding.sessionId) conflict("Launch binding changed.");
          this.live(a.binding); c.generation = a.binding.generation; break;
        case "sync":
          this.authorize(doc, a.binding);
          if (c.syncing || Object.hasOwn(a.cursors, a.binding.sessionId)) conflict("A sync is active or targets the coordinator.");
          c.syncing = true; delete c.lastError;
          c.batch = { id: input.requestId, throughRevision: input.baseRevision, cursors: a.cursors }; break;
        case "failure":
          if (c.batch?.id !== a.target && (c.sessionId !== a.target || c.generation)) conflict("Coordinator target changed.");
          c.syncing = false; delete c.batch; c.lastError = a.error.slice(0, 512); break;
      }
      pruneResolvedProposals(doc);
      const json = JSON.stringify(doc);
      if (Buffer.byteLength(json) > 480 * 1024 || !focusDocSchema.safeParse(doc).success)
        throw new FocusError(429, "Focus document limit exceeded.");
      this.db.prepare("INSERT OR REPLACE INTO focus_state VALUES(1,?)").run(json);
      this.db.prepare("INSERT INTO focus_receipts VALUES(?,?,?)").run(input.requestId, digest, doc.revision);
      check?.(); this.db.exec("COMMIT");
      this.changed(); return { doc, applied: true };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
}
