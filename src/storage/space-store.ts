import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type ZodType } from "zod";
import {
  MAX_SPACE_DOC_BYTES, MAX_SPACES, spaceAgentBindingSchema, spaceCreateSchema, spaceGrantSchema, spaceIdSchema,
  spaceOpsRequestSchema, type SpaceAgentBinding, type SpaceCreate, type SpaceDoc, type SpaceGrant,
  type SpaceList, type SpaceOpsRequest, type SpaceSelection,
} from "../protocol/space-protocol.js";
import { applySpaceBatch, scopedSpace, SpaceError, type SpaceScope } from "./space-domain.js";

export const SPACE_TABLES = ["spaces", "space_receipts", "space_grants", "space_grant_items"] as const;
export const SPACE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL,
    document TEXT NOT NULL, create_request_id TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS space_receipts (space_id TEXT NOT NULL, request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(space_id,request_id));
  CREATE TABLE IF NOT EXISTS space_grants (id TEXT PRIMARY KEY, space_id TEXT NOT NULL, session_id TEXT NOT NULL,
    generation TEXT NOT NULL, fingerprint TEXT NOT NULL, since INTEGER NOT NULL, expires INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS space_grant_expiry ON space_grants(space_id,expires);
  CREATE TABLE IF NOT EXISTS space_grant_items (space_id TEXT NOT NULL, handoff_id TEXT NOT NULL,
    item_id TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY(handoff_id,item_id));
  CREATE INDEX IF NOT EXISTS space_grant_element ON space_grant_items(space_id,item_id);
`;
export interface SpaceFence { live: SharedArrayBuffer }
type Check = () => void;
export function checkSpaceFence(fence?: SpaceFence) {
  if (fence && Atomics.load(new Int32Array(fence.live), 0)) throw new SpaceError(409, "Space session binding changed.");
}
const grantTTL = 60 * 60 * 1000;
const maxRevisions = 262_144;
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function valid<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new SpaceError(400, "Invalid Space request.");
  return parsed.data;
}
function sameRequest(stored: unknown, digest: string) {
  if (stored !== digest) throw new SpaceError(409, "Space request ID already used for a different request.");
}
function sameRevision(doc: SpaceDoc, revision: number | undefined) {
  if (revision !== undefined && revision !== doc.revision) throw new SpaceError(409, "Space revision changed; read it again before editing.");
}
function denied(): never { throw new SpaceError(403, "Handoff is unavailable for this session."); }
type Binding = Pick<SpaceAgentBinding, "sessionId" | "generation">;
type MaybePromise<T> = T | Promise<T>;
export interface SpaceOwnerAccess {
  list(): MaybePromise<SpaceList>;
  create(input: SpaceCreate): MaybePromise<SpaceDoc>;
  get(id: string): MaybePromise<SpaceDoc>;
  operations(id: string, request: SpaceOpsRequest): MaybePromise<SpaceDoc>;
  grant(id: string, input: SpaceGrant): MaybePromise<{ handoffId: string }>;
  revoke(id: string, handoffId: string): MaybePromise<void>;
}

/** Worker-owned documents; neither documents nor permission scopes enter the realtime snapshot. */
export class SpaceStore implements SpaceOwnerAccess {
  constructor(private readonly db: DatabaseSync, private readonly session: (id: string) =>
    { generation: string; connected: boolean; adapter: string; capabilities: { spaceTools?: true | undefined } } | undefined,
    private readonly changed: () => void) {}

  private transaction<T>(run: () => T, check?: Check): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      check?.();
      const result = run();
      check?.();
      this.db.exec("COMMIT");
      return result;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private target({ sessionId, generation }: Binding, online: boolean) {
    const current = this.session(sessionId);
    if (!current || current.adapter !== "extension" || current.generation !== generation ||
        (online && (!current.connected || !current.capabilities.spaceTools))) {
      throw new SpaceError(409, "Space session binding is unavailable or has changed.");
    }
  }
  list(): SpaceList {
    return { spaces: this.db.prepare("SELECT id,title,revision FROM spaces ORDER BY rowid").all().map(row => ({
      id: String(row.id), title: String(row.title), revision: Number(row.revision),
    })) };
  }
  create(input: SpaceCreate, check?: Check): SpaceDoc {
    const { title, requestId } = valid(spaceCreateSchema, input);
    let created = false;
    const result = this.transaction(() => {
      const existing = requestId && this.db.prepare("SELECT id,title FROM spaces WHERE create_request_id=?").get(requestId);
      if (existing) { sameRequest(existing.title, title); return this.get(String(existing.id)); }
      if (Number(this.db.prepare("SELECT COUNT(*) AS n FROM spaces").get()!.n) >= MAX_SPACES) throw new SpaceError(429, "Space list is full.");
      const doc: SpaceDoc = { id: randomUUID(), title, revision: 0, nodes: [], links: [], changes: [] };
      this.db.prepare("INSERT INTO spaces(id,title,revision,document,create_request_id) VALUES(?,?,0,?,?)")
        .run(doc.id, title, JSON.stringify(doc), requestId ?? null);
      created = true;
      return doc;
    }, check);
    if (created) this.changed();
    return result;
  }
  get(id: string): SpaceDoc {
    const row = this.db.prepare("SELECT document FROM spaces WHERE id=?").get(valid(spaceIdSchema, id));
    if (!row) throw new SpaceError(404, "Space not found.");
    return JSON.parse(String(row.document)) as SpaceDoc;
  }
  grant(id: string, input: SpaceGrant, check?: Check) {
    const grant = valid(spaceGrantSchema, input);
    return this.transaction(() => {
      this.target(grant, true);
      const doc = this.get(id), now = Date.now();
      const digest = fingerprint([id, grant.sessionId, grant.generation, grant.baseRevision ?? null, [...grant.nodeIds].sort()]);
      const prior = this.db.prepare("SELECT expires,fingerprint FROM space_grants WHERE id=?").get(grant.requestId);
      if (prior) {
        sameRequest(prior.fingerprint, digest);
        if (Number(prior.expires) <= now) denied();
      } else {
        sameRevision(doc, grant.baseRevision);
        const nodes = new Set(doc.nodes.map(node => node.id));
        if (!grant.nodeIds.every(nodeId => nodes.has(nodeId))) throw new SpaceError(409, "Selected Space nodes no longer exist.");
        const count = this.db.prepare("SELECT count(*) AS total,count(*) FILTER(WHERE expires>?) AS active FROM space_grants WHERE space_id=?").get(now, id)!;
        if (Number(count.active) >= 32 || Number(count.total) >= 65_536) throw new SpaceError(429, "Space handoff limit reached.");
        // Keep a small immutable receipt even after revocation so replay can never reactivate a grant.
        this.db.prepare("DELETE FROM space_grant_items WHERE handoff_id IN (SELECT id FROM space_grants WHERE space_id=? AND expires>0 AND expires<=?)").run(id, now);
        this.db.prepare("UPDATE space_grants SET expires=0 WHERE space_id=? AND expires>0 AND expires<=?").run(id, now);
        this.db.prepare("INSERT INTO space_grants VALUES(?,?,?,?,?,?,?)")
          .run(grant.requestId, id, grant.sessionId, grant.generation, digest, doc.revision, now + grantTTL);
        const insert = this.db.prepare("INSERT INTO space_grant_items VALUES(?,?,?,'selected')");
        for (const nodeId of grant.nodeIds) insert.run(id, grant.requestId, nodeId);
      }
      return { handoffId: grant.requestId };
    }, check);
  }
  revoke(id: string, handoffId: string, check?: Check) {
    valid(spaceIdSchema, id); valid(spaceIdSchema, handoffId);
    this.transaction(() => {
      this.db.prepare("UPDATE space_grants SET expires=0 WHERE space_id=? AND id=?").run(id, handoffId);
      this.db.prepare("DELETE FROM space_grant_items WHERE space_id=? AND handoff_id=?").run(id, handoffId);
    }, check);
  }
  private resolveGrant(binding: SpaceAgentBinding) {
    valid(spaceAgentBindingSchema, binding);
    const row = this.db.prepare("SELECT space_id,since,expires FROM space_grants WHERE id=? AND session_id=? AND generation=? AND expires>?")
      .get(binding.handoffId, binding.sessionId, binding.generation, Date.now());
    if (!row) denied();
    this.target(binding, true);
    const scope: SpaceScope = { selected: new Set(), owned: new Set(), edges: new Set(), since: Number(row.since) };
    const items = this.db.prepare("SELECT item_id,role FROM space_grant_items WHERE handoff_id=?").all(binding.handoffId);
    for (const item of items) {
      if (item.role === "selected") scope.selected.add(String(item.item_id));
      else if (item.role === "owned") scope.owned.add(String(item.item_id));
      else if (item.role === "edge") scope.edges.add(String(item.item_id));
    }
    return { id: String(row.space_id), expires: Number(row.expires), scope };
  }
  agentRead(binding: SpaceAgentBinding, check?: Check): SpaceSelection {
    const grant = this.resolveGrant(binding), doc = scopedSpace(this.get(grant.id), grant.scope);
    check?.();
    if (Date.now() >= grant.expires) denied();
    return doc;
  }
  agentOperations(binding: SpaceAgentBinding, input: SpaceOpsRequest, check?: Check): SpaceSelection {
    let expires = Infinity;
    const result = this.transaction(() => {
      const grant = this.resolveGrant(binding);
      expires = grant.expires;
      const { changed, doc } = this.apply(grant.id, input, { binding, scope: grant.scope });
      return { changed, doc: scopedSpace(doc, grant.scope) };
    }, () => { check?.(); if (Date.now() >= expires) denied(); });
    if (result.changed) this.changed();
    return result.doc;
  }
  operations(id: string, input: SpaceOpsRequest, check?: Check): SpaceDoc {
    const result = this.transaction(() => this.apply(id, input), check);
    if (result.changed) this.changed();
    return result.doc;
  }
  private apply(id: string, input: SpaceOpsRequest, agent?: { binding: SpaceAgentBinding; scope: SpaceScope }) {
    const request = valid(spaceOpsRequestSchema, input), previous = this.get(id);
    const digest = fingerprint([agent?.binding.handoffId ?? "human", request]);
    const prior = this.db.prepare("SELECT fingerprint FROM space_receipts WHERE space_id=? AND request_id=?").get(id, request.requestId);
    if (prior) {
      sameRequest(prior.fingerprint, digest);
      return { changed: false, doc: previous };
    }
    sameRevision(previous, request.baseRevision);
    // Keep compact identity receipts for the lifetime of the Space. Never recycle a request ID.
    if (previous.revision >= maxRevisions) throw new SpaceError(429, "Space revision limit reached.");
    const actor = agent ? `agent:${agent.binding.sessionId}@${agent.binding.generation}` : "human";
    const { doc, removed, addedNodes, addedEdges } = applySpaceBatch(previous, request, actor, agent?.scope,
      (sessionId, generation) => this.target({ sessionId, generation }, false));
    let json = JSON.stringify(doc);
    while (Buffer.byteLength(json) > MAX_SPACE_DOC_BYTES && doc.changes.length > 1) {
      doc.changes.splice(0, Math.ceil((doc.changes.length - 1) / 2));
      json = JSON.stringify(doc);
    }
    if (Buffer.byteLength(json) > MAX_SPACE_DOC_BYTES) throw new SpaceError(429, "Space document size limit reached.");
    this.db.prepare("UPDATE spaces SET document=?,revision=? WHERE id=?").run(json, doc.revision, id);
    // Element UUID reuse must not resurrect either a previous selection or ownership.
    const forget = this.db.prepare("DELETE FROM space_grant_items WHERE space_id=? AND item_id=?");
    for (const item of removed) forget.run(id, item);
    if (agent) {
      const insert = this.db.prepare("INSERT INTO space_grant_items VALUES(?,?,?,?)");
      for (const item of addedNodes) insert.run(id, agent.binding.handoffId, item, "owned");
      for (const item of addedEdges) insert.run(id, agent.binding.handoffId, item, "edge");
    }
    this.db.prepare("INSERT INTO space_receipts VALUES(?,?,?,?)").run(id, request.requestId, digest, doc.revision);
    return { changed: true, doc };
  }
}
