import type { Stats } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InspectionSnapshot } from "../protocol/session-inspection-protocol.js";

type TodosSnapshot = Extract<InspectionSnapshot, { kind: "todos" }>;
interface CachedTodoMetadata {
  signature: string;
  order: Map<string, number>;
  deps: Map<string, string[]>;
}

const uuid = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const MAX_DB_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 32;
const MAX_SNAPSHOT_BYTES = 96 * 1024;
const metadataCache = new Map<string, CachedTodoMetadata>();

function copilotHome(explicit: string | undefined): string | undefined {
  const home = explicit ?? process.env.COPILOT_HOME ?? join(homedir(), ".copilot");
  return home.trim() ? resolve(home) : undefined;
}

function contained(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function ownedByCurrentUser(info: Stats): boolean {
  return !process.getuid || info.uid === process.getuid();
}

async function isPrivateDirectory(path: string, allowLinked = false): Promise<boolean> {
  try {
    let info = await lstat(path);
    if (allowLinked && info.isSymbolicLink()) {
      if (!ownedByCurrentUser(info)) return false;
      info = await stat(path);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    return ownedByCurrentUser(info);
  } catch {
    return false;
  }
}

async function resolveSessionDb(nativeSessionId: string, explicitHome?: string): Promise<{ path: string; signature: string } | undefined> {
  if (!uuid.test(nativeSessionId)) return undefined;
  const root = copilotHome(explicitHome);
  if (!root) return undefined;
  const stateRoot = resolve(root, "session-state");
  const sessionDir = resolve(stateRoot, nativeSessionId);
  const dbPath = resolve(sessionDir, "session.db");
  if (!contained(root, stateRoot) || !contained(stateRoot, sessionDir) || !contained(sessionDir, dbPath)) return undefined;
  if (!(await isPrivateDirectory(root, true))) return undefined;
  if (!(await isPrivateDirectory(stateRoot))) return undefined;
  if (!(await isPrivateDirectory(sessionDir))) return undefined;
  try {
    const info = await lstat(dbPath);
    if (info.isSymbolicLink() || !info.isFile() || !ownedByCurrentUser(info) || info.size > MAX_DB_BYTES) return undefined;
    const signature = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
    return { path: dbPath, signature };
  } catch {
    return undefined;
  }
}

function readMetadata(dbPath: string, signature: string): CachedTodoMetadata | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 50;");
    const order = new Map<string, number>();
    try {
      const rows = db.prepare("SELECT id FROM todos ORDER BY rowid ASC LIMIT 256").all() as Array<{ id?: unknown }>;
      for (const row of rows) {
        if (typeof row.id === "string" && row.id && row.id.length <= 256 && !order.has(row.id)) {
          order.set(row.id, order.size);
        }
      }
    } catch { /* todos table may not exist yet */ }
    const deps = new Map<string, string[]>();
    try {
      const edges = db.prepare("SELECT todo_id, depends_on FROM todo_deps LIMIT 512").all() as Array<{ todo_id?: unknown; depends_on?: unknown }>;
      for (const edge of edges) {
        const todoId = typeof edge.todo_id === "string" ? edge.todo_id.trim() : "";
        const dependsOn = typeof edge.depends_on === "string" ? edge.depends_on.trim() : "";
        if (!todoId || !dependsOn || todoId === dependsOn || todoId.length > 256 || dependsOn.length > 256) continue;
        let list = deps.get(todoId);
        if (!list) { list = []; deps.set(todoId, list); }
        if (list.length < 32 && !list.includes(dependsOn)) list.push(dependsOn);
      }
    } catch { /* todo_deps table may not exist yet */ }
    return { signature, order, deps };
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function remember(key: string, entry: CachedTodoMetadata): void {
  metadataCache.delete(key);
  metadataCache.set(key, entry);
  while (metadataCache.size > MAX_CACHE_ENTRIES) {
    const oldest = metadataCache.keys().next().value;
    if (oldest === undefined) break;
    metadataCache.delete(oldest);
  }
}

/**
 * Enrich a native Copilot `todos` snapshot with read-only `todo_deps` and creation order
 * from `<copilotHome>/session-state/<nativeSessionId>/session.db` without mutating or persisting history.
 */
export async function enrichNativeTodos(
  nativeSessionId: string,
  snapshot: TodosSnapshot,
  explicitHome?: string,
): Promise<TodosSnapshot> {
  if (!snapshot.rows.length) return snapshot;
  const resolved = await resolveSessionDb(nativeSessionId, explicitHome);
  if (!resolved) return snapshot;
  const cacheKey = `${resolved.path}`;
  let meta = metadataCache.get(cacheKey);
  if (!meta || meta.signature !== resolved.signature) {
    meta = readMetadata(resolved.path, resolved.signature);
    if (!meta) return snapshot;
    remember(cacheKey, meta);
  } else {
    remember(cacheKey, meta);
  }
  if (!meta.deps.size && !meta.order.size) return snapshot;
  const indexed = snapshot.rows.map((row, index) => ({ row, index }));
  if (meta.order.size) {
    indexed.sort((left, right) => {
      const leftOrder = left.row.id ? meta.order.get(left.row.id) : undefined;
      const rightOrder = right.row.id ? meta.order.get(right.row.id) : undefined;
      if (leftOrder !== undefined && rightOrder !== undefined) return leftOrder - rightOrder;
      if (leftOrder !== undefined) return -1;
      if (rightOrder !== undefined) return 1;
      return left.index - right.index;
    });
  }
  const rows = indexed.map(({ row }) => {
    const extra = row.id ? meta.deps.get(row.id) : undefined;
    if (!extra?.length) return row;
    const merged: string[] = [];
    for (const dep of [...(row.dependsOn ?? []), ...extra]) {
      if (dep && dep !== row.id && merged.length < 32 && !merged.includes(dep)) merged.push(dep);
    }
    return merged.length ? { ...row, dependsOn: merged } : row;
  });
  const enriched: TodosSnapshot = { ...snapshot, rows };
  return Buffer.byteLength(JSON.stringify(enriched)) <= MAX_SNAPSHOT_BYTES ? enriched : snapshot;
}
