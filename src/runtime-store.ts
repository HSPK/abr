import { isDeepStrictEqual } from "node:util";
import { sessionSchema, sessionAnnotationsSchema, type Session, type Machine, type SessionAnnotations, type Command, type CommandResult } from "./protocol.js";
import type { BrowserSession, StoreChange } from "./store.js";
import type { ConnectionDelivery } from "./connection-delivery.js";
import { MAX_REALTIME_BYTES, type RealtimeSnapshot } from "./store-protocol.js";
import { StorePersistence, PersistenceError, type PersistenceOptions } from "./store-persistence.js";
import { favoriteKey, favoriteTargetSchema, type FavoriteTarget } from "./favorites.js";
import { inventoryAliasKey, inventoryAliasSchema, type InventoryAlias } from "./inventory-aliases.js";

export class RuntimeStore {
  private readonly sessionCache = new Map<string, Session>();
  private readonly machineCache = new Map<string, Machine>();
  private readonly annotationCache = new Map<string, SessionAnnotations>();
  private readonly browserCache = new Map<string, BrowserSession>();
  private readonly favoriteCache = new Map<string, FavoriteTarget>();
  private readonly aliasCache = new Map<string, InventoryAlias>();
  private favoriteRevision = 0;
  private readonly contacts = new Map<string, number>();
  private readonly sizes = new Map<string, number>();
  private readonly listeners = new Set<(change: StoreChange) => void>();
  private cacheBytes = 0;
  private reservedBytes = 0;
  private reservedRows = 0;
  private closing: Promise<void> | undefined;
  private constructor(private readonly persistence: StorePersistence, snapshot: RealtimeSnapshot) {
    for (const value of snapshot.sessions) this.cache(this.sessionCache, "s:", value.id, value);
    for (const value of snapshot.machines) this.cache(this.machineCache, "m:", value.id, value);
    for (const [id, value] of Object.entries(snapshot.annotations)) this.cache(this.annotationCache, "a:", id, value);
    for (const value of snapshot.browserSessions) this.cache(this.browserCache, "b:", value.sessionHash, value);
    for (const value of snapshot.favorites.items) this.cache(this.favoriteCache, "f:", favoriteKey(value), value);
    for (const value of snapshot.aliases) this.cache(this.aliasCache, "l:", inventoryAliasKey(value.target), value);
    this.favoriteRevision = snapshot.favorites.revision;
    this.persistence.onCommandsChanged = () => this.changed({ type: "commands" });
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
  }
  private reserveCache(key: string, value: unknown) {
    const bytes = Buffer.byteLength(JSON.stringify(value)) + 128;
    // Earlier queued mutations may remove or shrink the currently cached row.
    this.checkCache(key, value, this.sizes.get(key) ?? 0, this.sizes.has(key) ? 1 : 0);
    this.reservedBytes += bytes; this.reservedRows++;
    return () => { this.reservedBytes -= bytes; this.reservedRows--; };
  }
  private cache<T>(map: Map<string, T>, prefix: string, id: string, value: T) {
    const key = prefix + id, size = Buffer.byteLength(JSON.stringify(value)) + 128;
    this.cacheBytes += size - (this.sizes.get(key) ?? 0); this.sizes.set(key, size); map.set(id, value);
  }
  private deleteBrowser(hash: string) {
    this.cacheBytes -= this.sizes.get("b:" + hash) ?? 0; this.sizes.delete("b:" + hash); this.browserCache.delete(hash);
  }
  onChange(listener: (change: StoreChange) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed(change: StoreChange) {
    for (const listener of this.listeners) try { listener(change); } catch { console.error("[abr-store] change listener failed"); }
  }
  notifyHistoryChanged(sessionId: string) { this.changed({ type: "events", sessionId }); }
  notifyHistory(sessionId: string) { this.notifyHistoryChanged(sessionId); }
  getSession(id: string) { const value = this.sessionCache.get(id); return value ? structuredClone(value) : undefined; }
  sessions() { return [...this.sessionCache.values()].sort((a, b) => a.id.localeCompare(b.id)).map(value => structuredClone(value)); }
  machines() { return [...this.machineCache.values()].sort((a, b) => a.id.localeCompare(b.id)).map(value => ({ ...value })); }
  annotations() { return structuredClone(Object.fromEntries(this.annotationCache)); }
  aliases() { return structuredClone([...this.aliasCache].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value)); }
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
      else {
        this.cacheBytes -= this.sizes.get("f:" + key) ?? 0;
        this.sizes.delete("f:" + key); this.favoriteCache.delete(key);
      }
      const changed = result.revision !== this.favoriteRevision;
      this.favoriteRevision = result.revision;
      if (changed) this.changed({ type: "sessions" });
    }, settled);
  }
  putSession(session: Session) {
    const value = sessionSchema.parse(session), previous = this.sessionCache.get(value.id);
    const machine = this.machineCache.has(value.machineId) ? undefined : { id: value.machineId, connected: false };
    this.checkCache("s:" + value.id, value, machine ? Buffer.byteLength(JSON.stringify(machine)) + 128 : 0, machine ? 1 : 0);
    const changed = !isDeepStrictEqual({ ...previous, updatedAt: undefined }, { ...value, updatedAt: undefined });
    this.persistence.observe("s:" + value.id, { kind: "session", value }, () => this.changed({ type: "sessions" }), changed);
    this.cache(this.sessionCache, "s:", value.id, value);
    if (machine) this.cache(this.machineCache, "m:", value.machineId, machine);
  }
  registerMachine(id: string, hostname?: string) {
    const previous = this.machineCache.get(id);
    if (previous?.connected && (hostname === undefined || hostname === previous.hostname)) { this.touchMachine(id); return; }
    const now = new Date(), value = { ...previous, id, connected: true, ...(hostname === undefined ? {} : { hostname }), lastSeenAt: now.toISOString() };
    this.saveMachine(value, true); this.contacts.set(id, now.getTime());
  }
  private saveMachine(value: Machine, notify: boolean) {
    this.checkCache("m:" + value.id, value);
    this.persistence.observe("m:" + value.id, { kind: "machine", value }, () => this.changed({ type: "sessions" }), notify);
    this.cache(this.machineCache, "m:", value.id, value);
  }
  touchMachine(id: string) {
    const previous = this.machineCache.get(id);
    if (!previous?.connected) return;
    const now = new Date(), value = { ...previous, lastSeenAt: now.toISOString() };
    if (now.getTime() - (this.contacts.get(id) ?? 0) >= 60000) { this.saveMachine(value, false); this.contacts.set(id, now.getTime()); }
    else this.cache(this.machineCache, "m:", id, value);
  }
  disconnectMachine(id: string) {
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
    const settled = this.reserveCache("a:" + id, { ...parsed, notifyWhenFinish: parsed.notifyWhenFinish ?? false, revision: parsed.revision + 1 });
    return this.persistence.call("setAnnotations", [id, parsed], result => {
      if (result) { this.cache(this.annotationCache, "a:", id, result); this.changed({ type: "sessions" }); }
    }, settled);
  }
  validBrowserSession(hash: string, fingerprint: string, now = new Date()) {
    const value = this.browserCache.get(hash);
    return value && value.credentialFingerprint === fingerprint && Date.parse(value.expiresAt) > now.getTime() ? { ...value } : undefined;
  }
  saveBrowserSession(hash: string, fingerprint: string, expiresAt: string) {
    for (const [key, value] of this.browserCache) if (Date.parse(value.expiresAt) <= Date.now()) this.deleteBrowser(key);
    const value = { sessionHash: hash, credentialFingerprint: fingerprint, expiresAt };
    const settled = this.reserveCache("b:" + hash, value);
    return this.persistence.call("saveBrowserSession", [hash, fingerprint, expiresAt], () => this.cache(this.browserCache, "b:", hash, value), settled);
  }
  revokeBrowserSession(hash: string) { return this.persistence.call("revokeBrowserSession", [hash], () => this.deleteBrowser(hash)); }
  command(id: string) { return this.persistence.call("command", [id]); }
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
