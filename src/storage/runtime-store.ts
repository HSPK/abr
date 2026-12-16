import { isDeepStrictEqual } from "node:util";
import { sessionSchema, sessionAnnotationsSchema, type Session, type Machine, type SessionAnnotations, type Command, type CommandResult } from "../protocol.js";
import type { BrowserSession, StoreChange } from "./store.js";
import type { ConnectionDelivery } from "../protocol/connection-delivery.js";
import { MAX_REALTIME_BYTES, type RealtimeSnapshot } from "./store-protocol.js";
import { StorePersistence, PersistenceError, type PersistenceOptions } from "./store-persistence.js";
import { favoriteKey, favoriteTargetSchema, projectKey, type FavoriteTarget } from "../protocol/favorites.js";
import { inventoryAliasKey, inventoryAliasSchema, type InventoryAlias } from "../protocol/inventory-aliases.js";
import { projectColorMutationSchema, type ProjectColor, type ProjectColorMutation } from "../protocol/project-colors.js";
import { readMarkerMutationSchema, type ReadMarker, type ReadMarkerMutation } from "../protocol/read-markers.js";
import type { SpaceAgentBinding, SpaceOpsRequest } from "../protocol/space-protocol.js";
import type { FocusBinding } from "../protocol/focus-protocol.js";
import type { FocusAccess } from "./focus-store.js";
import { checkSpaceFence, type SpaceFence, type SpaceOwnerAccess } from "./space-store.js";

export class RuntimeStore {
  private readonly sessionCache = new Map<string, Session>();
  private readonly machineCache = new Map<string, Machine>();
  private readonly annotationCache = new Map<string, SessionAnnotations>();
  private readonly readMarkerCache = new Map<string, ReadMarker>();
  private readonly browserCache = new Map<string, BrowserSession>();
  private readonly favoriteCache = new Map<string, FavoriteTarget>();
  private readonly aliasCache = new Map<string, InventoryAlias>();
  private readonly projectColorCache = new Map<string, ProjectColor>();
  private favoriteRevision = 0;
  private readonly contacts = new Map<string, number>();
  private readonly sessionContacts = new Map<string, number>();
  private readonly sizes = new Map<string, number>();
  private readonly listeners = new Set<(change: StoreChange) => void>();
  private readonly agentFences = new Map<string, SpaceFence & { callers: number }>();
  private cacheBytes = 0;
  private reservedBytes = 0;
  private reservedRows = 0;
  private closing: Promise<void> | undefined;
  private constructor(private readonly persistence: StorePersistence, snapshot: RealtimeSnapshot) {
    for (const value of snapshot.sessions) this.cache(this.sessionCache, "s:", value.id, value);
    for (const value of snapshot.machines) this.cache(this.machineCache, "m:", value.id, value);
    for (const [id, value] of Object.entries(snapshot.annotations)) this.cache(this.annotationCache, "a:", id, value);
    for (const [id, value] of Object.entries(snapshot.readMarkers)) this.cache(this.readMarkerCache, "r:", id, value);
    for (const value of snapshot.browserSessions) this.cache(this.browserCache, "b:", value.sessionHash, value);
    for (const value of snapshot.favorites.items) this.cache(this.favoriteCache, "f:", favoriteKey(value), value);
    for (const value of snapshot.aliases) this.cache(this.aliasCache, "l:", inventoryAliasKey(value.target), value);
    for (const value of snapshot.projectColors) this.cache(this.projectColorCache, "p:", projectKey(value.machineId, value.cwd), value);
    this.favoriteRevision = snapshot.favorites.revision;
    this.persistence.onCommandsChanged = () => this.changed({ type: "commands" });
    this.persistence.onSpacesChanged = () => this.changed({ type: "spaces" });
    this.persistence.onFocusChanged = () => this.changed({ type: "focus" });
  }
  static async open(path: string, options: PersistenceOptions = {}) {
    const persistence = new StorePersistence(path, options);
    try { return new RuntimeStore(persistence, await persistence.snapshot()); }
    catch (error) { await persistence.close().catch(() => {}); throw error; }
  }
  private checkCache(key: string, value: unknown, extraBytes = 0, extraRows = 0) {
    const size = Buffer.byteLength(JSON.stringify(value)) + 128;
    if (this.cacheBytes + this.reservedBytes - (this.sizes.get(key) ?? 0) + size + extraBytes > MAX_REALTIME_BYTES ||
        this.sizes.size + this.reservedRows + extraRows + (this.sizes.has(key) ? 0 : 1) > 16384) throw new PersistenceError("Realtime metadata cache is full.");
    return size;
  }
  private reserveCache(key: string, value: unknown) {
    // Earlier queued mutations may remove or shrink the currently cached row.
    const bytes = this.checkCache(key, value, this.sizes.get(key) ?? 0, this.sizes.has(key) ? 1 : 0);
    this.reservedBytes += bytes; this.reservedRows++;
    return () => { this.reservedBytes -= bytes; this.reservedRows--; };
  }
  private cache<T>(map: Map<string, T>, prefix: string, id: string, value: T, size = Buffer.byteLength(JSON.stringify(value)) + 128) {
    const key = prefix + id;
    this.cacheBytes += size - (this.sizes.get(key) ?? 0); this.sizes.set(key, size); map.set(id, value);
  }
  private deleteCache<T>(map: Map<string, T>, prefix: string, id: string) {
    this.cacheBytes -= this.sizes.get(prefix + id) ?? 0; this.sizes.delete(prefix + id); map.delete(id);
  }
  onChange(listener: (change: StoreChange) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed(change: StoreChange) {
    for (const listener of this.listeners) try { listener(change); } catch { console.error("[abr-store] change listener failed"); }
  }
  notifyHistoryChanged(sessionId: string) { this.changed({ type: "events", sessionId }); }
  readonly focus = {
    get: () => this.persistence.call("focusGet", []),
    replay: (kind, input) => this.persistence.call("focusReplay", [kind, input]),
    write: action => {
      const binding = "binding" in action ? action.binding :
        action.kind === "config" && action.input.action === "bind" ? action.input : undefined;
      return binding ? this.withAgentBinding(binding, fence => this.persistence.call("focusWrite", [action, fence]), "focusTools")
        : this.persistence.call("focusWrite", [action]);
    },
  } satisfies FocusAccess;
  focusAgentRead(binding: FocusBinding) {
    return this.withAgentBinding(binding, fence => this.persistence.call("focusAgentRead", [binding, fence]), "focusTools");
  }
  readonly space = {
    list: () => this.persistence.call("spaceList", []),
    create: input => this.persistence.call("spaceCreate", [input]),
    get: id => this.persistence.call("spaceGet", [id]),
    operations: (id, input) => this.persistence.call("spaceOperations", [id, input]),
    grant: (id, input) => this.withAgentBinding(input, fence => this.persistence.call("spaceGrant", [id, input, fence])),
    revoke: (id, handoffId) => this.persistence.call("spaceRevoke", [id, handoffId]),
  } satisfies SpaceOwnerAccess;
  spaceAgentRead(binding: SpaceAgentBinding) {
    return this.withAgentBinding(binding, fence => this.persistence.call("spaceAgentRead", [binding, fence]));
  }
  spaceAgentOperations(binding: SpaceAgentBinding, input: SpaceOpsRequest) {
    return this.withAgentBinding(binding, fence => this.persistence.call("spaceAgentOperations", [binding, input, fence]));
  }
  private async withAgentBinding<T>({ sessionId, generation }: Pick<SpaceAgentBinding, "sessionId" | "generation">,
    action: (fence: SpaceFence) => Promise<T>, capability: "spaceTools" | "focusTools" = "spaceTools"): Promise<T> {
    const session = this.sessionCache.get(sessionId);
    if (!session?.connected || session.adapter !== "extension" || session.generation !== generation ||
        !session.capabilities[capability] || !this.machineCache.get(session.machineId)?.connected) {
      throw new PersistenceError("Agent session binding is unavailable or has changed.", 409);
    }
    let fence = this.agentFences.get(sessionId);
    if (!fence) {
      fence = { live: new SharedArrayBuffer(4), callers: 0 };
      this.agentFences.set(sessionId, fence);
    }
    fence.callers++;
    try { const result = await action({ live: fence.live }); checkSpaceFence(fence); return result; }
    finally { if (!--fence.callers && this.agentFences.get(sessionId) === fence) this.agentFences.delete(sessionId); }
  }
  private invalidateAgentBinding(sessionId: string) {
    const fence = this.agentFences.get(sessionId);
    if (fence) { Atomics.store(new Int32Array(fence.live), 0, 1); this.agentFences.delete(sessionId); }
  }
  getSession(id: string) { const value = this.sessionCache.get(id); return value ? structuredClone(value) : undefined; }
  sessions() { return structuredClone([...this.sessionCache.values()].sort((a, b) => a.id.localeCompare(b.id))); }
  hasMachine(id: string) { return this.machineCache.has(id); }
  hasProject(machineId: string, cwd: string): boolean {
    const key = projectKey(machineId, cwd);
    for (const session of this.sessionCache.values()) {
      if (session.machineId === machineId && session.adapter === "extension" && projectKey(machineId, session.cwd) === key) return true;
    }
    return false;
  }
  machines() { return [...this.machineCache.values()].sort((a, b) => a.id.localeCompare(b.id)).map(value => ({ ...value })); }
  annotations() { return structuredClone(Object.fromEntries(this.annotationCache)); }
  readMarkers() { return structuredClone(Object.fromEntries(this.readMarkerCache)); }
  setReadMarker(input: ReadMarkerMutation) {
    const parsed = readMarkerMutationSchema.parse(input), id = parsed.sessionId;
    const previous = this.readMarkerCache.get(id);
    const settled = this.reserveCache("r:" + id, { revision: parsed.revision + 1,
      responseId: (!parsed.manualUnread && parsed.responseId) || previous?.responseId || null, manualUnread: parsed.manualUnread });
    return this.persistence.call("setReadMarker", [parsed], result => {
      if (result && result.revision > (this.readMarkerCache.get(id)?.revision ?? 0)) {
        this.cache(this.readMarkerCache, "r:", id, result); this.changed({ type: "sessions" });
      }
    }, settled);
  }
  aliases() { return structuredClone([...this.aliasCache].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value)); }
  projectColors() { return structuredClone([...this.projectColorCache.values()]); }
  setProjectColor(input: ProjectColorMutation) {
    const value = projectColorMutationSchema.parse(input), key = projectKey(value.machineId, value.cwd);
    if (!this.projectColorCache.has(key) && this.projectColorCache.size + this.reservedRows >= 10000) throw new PersistenceError("Too many project colors.");
    const settled = this.reserveCache("p:" + key, { ...value, revision: Number.MAX_SAFE_INTEGER });
    return this.persistence.call("setProjectColor", [value], result => {
      this.cache(this.projectColorCache, "p:", key, result);
      this.changed({ type: "sessions" });
    }, settled);
  }
  setAlias(value: InventoryAlias) {
    const parsed = inventoryAliasSchema.parse(value), key = inventoryAliasKey(parsed.target);
    if (!this.aliasCache.has(key) && this.aliasCache.size + this.reservedRows >= 10000) throw new PersistenceError("Too many inventory aliases.");
    const settled = this.reserveCache("l:" + key, { ...parsed, revision: parsed.revision + 1 });
    return this.persistence.call("setAlias", [parsed], result => {
      if (result) { this.cache(this.aliasCache, "l:", key, result); this.changed({ type: "sessions" }); }
    }, settled);
  }
  favorites() { return { revision: this.favoriteRevision, items: structuredClone([...this.favoriteCache].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value)) }; }
  setFavorite(target: FavoriteTarget, starred: boolean) {
    const parsed = favoriteTargetSchema.parse(target), key = favoriteKey(parsed);
    if (starred && !this.favoriteCache.has(key) && this.favoriteCache.size + this.reservedRows >= 10000) throw new PersistenceError("Too many starred items.");
    const settled = starred ? this.reserveCache("f:" + key, parsed) : undefined;
    return this.persistence.call("setFavorite", [parsed, starred], result => {
      if (result.starred) this.cache(this.favoriteCache, "f:", key, result.target);
      else this.deleteCache(this.favoriteCache, "f:", key);
      const changed = result.revision !== this.favoriteRevision;
      this.favoriteRevision = result.revision;
      if (changed) this.changed({ type: "sessions" });
    }, settled);
  }
  putSession(session: Session) {
    const value = sessionSchema.parse(session), previous = this.sessionCache.get(value.id);
    if (this.agentFences.has(value.id) && (!value.connected || previous?.generation !== value.generation ||
        previous.adapter !== value.adapter || !isDeepStrictEqual(previous.capabilities, value.capabilities))) {
      this.invalidateAgentBinding(value.id);
    }
    const machine = this.machineCache.has(value.machineId) ? undefined : { id: value.machineId, connected: false };
    const machineBytes = machine ? Buffer.byteLength(JSON.stringify(machine)) + 128 : 0;
    const size = this.checkCache("s:" + value.id, value, machineBytes, machine ? 1 : 0);
    const changed = !isDeepStrictEqual({ ...previous, updatedAt: undefined }, { ...value, updatedAt: undefined });
    const now = Date.now();
    if (changed || now - (this.sessionContacts.get(value.id) ?? 0) >= 60000) {
      this.persistence.observe("s:" + value.id, { kind: "session", value }, () => this.changed({ type: "sessions" }), changed);
      this.sessionContacts.set(value.id, now);
    }
    this.cache(this.sessionCache, "s:", value.id, value, size);
    if (machine) this.cache(this.machineCache, "m:", value.machineId, machine, machineBytes);
  }
  registerMachine(id: string, hostname?: string) {
    const previous = this.machineCache.get(id);
    if (previous?.connected && (hostname === undefined || hostname === previous.hostname)) { this.touchMachine(id); return; }
    const now = new Date(), value = { ...previous, id, connected: true, ...(hostname === undefined ? {} : { hostname }), lastSeenAt: now.toISOString() };
    this.saveMachine(value, true); this.contacts.set(id, now.getTime());
  }
  private saveMachine(value: Machine, notify: boolean) {
    const size = this.checkCache("m:" + value.id, value);
    this.persistence.observe("m:" + value.id, { kind: "machine", value }, () => this.changed({ type: "sessions" }), notify);
    this.cache(this.machineCache, "m:", value.id, value, size);
  }
  touchMachine(id: string) {
    const previous = this.machineCache.get(id);
    if (!previous?.connected) return;
    const now = new Date(), value = { ...previous, lastSeenAt: now.toISOString() };
    if (now.getTime() - (this.contacts.get(id) ?? 0) >= 60000) { this.saveMachine(value, false); this.contacts.set(id, now.getTime()); }
    else this.cache(this.machineCache, "m:", id, value);
  }
  disconnectMachine(id: string) {
    for (const sessionId of this.agentFences.keys()) if (this.sessionCache.get(sessionId)?.machineId === id) this.invalidateAgentBinding(sessionId);
    const previous = this.machineCache.get(id);
    if (previous?.connected) this.saveMachine({ ...previous, connected: false }, true);
    this.contacts.delete(id);
  }
  offline(machineId?: string) {
    const changed: Session[] = [];
    for (const session of this.sessionCache.values()) if (session.connected && (!machineId || session.machineId === machineId)) {
      const value = { ...session, connected: false, activity: "unknown" as const, updatedAt: new Date().toISOString() };
      this.putSession(value); changed.push(value);
    }
    return changed;
  }
  setAnnotations(id: string, value: SessionAnnotations) {
    const parsed = sessionAnnotationsSchema.parse(value);
    const settled = this.reserveCache("a:" + id, { ...parsed, revision: parsed.revision + 1 });
    return this.persistence.call("setAnnotations", [id, parsed], result => {
      if (result) { this.cache(this.annotationCache, "a:", id, result); this.changed({ type: "sessions" }); }
    }, settled);
  }
  validBrowserSession(hash: string, fingerprint: string, now = new Date()) {
    const value = this.browserCache.get(hash);
    return value && value.credentialFingerprint === fingerprint && Date.parse(value.expiresAt) > now.getTime() ? { ...value } : undefined;
  }
  saveBrowserSession(hash: string, fingerprint: string, expiresAt: string) {
    for (const [key, value] of this.browserCache) if (Date.parse(value.expiresAt) <= Date.now()) this.deleteCache(this.browserCache, "b:", key);
    const value = { sessionHash: hash, credentialFingerprint: fingerprint, expiresAt };
    const settled = this.reserveCache("b:" + hash, value);
    return this.persistence.call("saveBrowserSession", [hash, fingerprint, expiresAt], () => this.cache(this.browserCache, "b:", hash, value), settled);
  }
  revokeBrowserSession(hash: string) { return this.persistence.call("revokeBrowserSession", [hash], () => this.deleteCache(this.browserCache, "b:", hash)); }
  command(id: string) { return this.persistence.call("command", [id]); }
  /** Keep receipt-only callers off the queued-payload transfer path. */
  commandReceipt(id: string) { return this.persistence.call("commandReceipt", [id]); }
  claimCommand(command: Command, result: CommandResult) { return this.persistence.call("claimCommand", [command, result]); }
  addCommand(command: Command, result: CommandResult) { return this.persistence.call("addCommand", [command, result]); }
  setResult(result: CommandResult) { return this.persistence.call("setResult", [result]); }
  markUnconfirmed(ids: ReadonlySet<string>, reason: string) { return this.persistence.call("markUnconfirmed", [[...ids], reason]); }
  resultPage(after = "") { return this.persistence.call("resultPage", [after]); }
  connectionDelivery(id: string) { return this.persistence.call("connectionDelivery", [id]); }
  claimConnectionDelivery(fingerprint: string, receipt: ConnectionDelivery) { return this.persistence.call("claimConnectionDelivery", [fingerprint, receipt]); }
  settleConnectionDelivery(receipt: ConnectionDelivery) { return this.persistence.call("settleConnectionDelivery", [receipt]); }
  pendingPayloadBytes() { return this.persistence.pendingBytes + this.persistence.pendingCommandBytes(); }
  persistenceStatus() { return this.persistence.status(); }
  flush() { return this.persistence.call("flush", []); }
  closeAsync() { return this.closing ??= this.persistence.close().finally(() => this.listeners.clear()); }
}
