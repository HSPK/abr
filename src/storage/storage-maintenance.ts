import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { requirePrivate, setStorageHome, storageHome } from "../shared/config.js";
import { BridgeStore } from "./store.js";

const retainedTables = ["sessions", "machines", "commands", "permission_claims", "browser_sessions", "session_annotations", "session_read_markers", "message_pins", "connection_deliveries", "teams_pending", "favorites", "inventory_aliases", "project_colors", "projects", "project_records", "inbox"] as const;
const retainedNames = new Set<string>(retainedTables);
const historicalTables = new Set(["events", "event_projection", "event_search", "tool_details", "store_meta", "sqlite_sequence", "sqlite_stat1", "sqlite_stat4"]);
const identifier = (value: string): string => `"${value.replaceAll('"', '""')}"`;
const gone = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

export interface StorageCompaction {
  database: "server.sqlite" | "daemon.sqlite";
  beforeBytes: number;
  afterBytes: number;
  retainedRows: Record<string, number>;
}

async function fileExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if (gone(error)) return false; throw error; }
}

interface DatabasePath {
  database: StorageCompaction["database"];
  path: string;
  identity: { dev: number; ino: number };
}

interface LockedDatabase extends DatabasePath {
  original: DatabaseSync;
  temporary: string;
  beforeBytes: number;
  retainedRows: Record<string, number>;
}

function sqliteBusy(error: unknown): boolean {
  return error instanceof Error && "errcode" in error && typeof error.errcode === "number" &&
    [5, 6].includes(error.errcode & 0xff);
}

async function checkIdentity(database: DatabasePath): Promise<void> {
  const current = await lstat(database.path);
  if (!current.isFile() || current.dev !== database.identity.dev || current.ino !== database.identity.ino) {
    throw new Error(`Database path changed during compaction: ${database.database}; no replacement was installed for that path`);
  }
}

async function lockDatabase(database: DatabasePath): Promise<LockedDatabase> {
  await checkIdentity(database);
  const original = new DatabaseSync(database.path);
  const busy = () => new Error(`Database is open or busy: ${database.database}; stop the erga server and daemon before compacting`);
  try {
    original.exec("PRAGMA busy_timeout=0");
    // Leaving WAL requires its other connections to close, including idle BridgeStores.
    if (original.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") throw busy();
    if (original.prepare("PRAGMA locking_mode=EXCLUSIVE").get()?.locking_mode !== "exclusive") throw busy();
    original.exec("BEGIN EXCLUSIVE");
    await checkIdentity(database);
    return {
      ...database, original,
      temporary: join(dirname(database.path), `.${database.database}.compact-${randomUUID()}`),
      beforeBytes: (await stat(database.path)).size,
      retainedRows: {},
    };
  } catch (error) {
    original.close();
    if (sqliteBusy(error)) throw new Error(busy().message, { cause: error });
    throw error;
  }
}

async function removeEmptySidecars(path: string): Promise<void> {
  const wal = `${path}-wal`;
  if (await fileExists(wal)) {
    const info = await lstat(wal);
    if (!info.isFile() || info.size !== 0) throw new Error("Database still has an active write-ahead log; compaction was not installed");
    await unlink(wal);
  }
  const shm = `${path}-shm`;
  if (await fileExists(shm)) {
    if (!(await lstat(shm)).isFile()) throw new Error("Unexpected database shared-memory file");
    await unlink(shm);
  }
}

function retainedSourceTables(original: DatabaseSync): string[] {
  const tables = original.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name));
  for (const table of tables) {
    if (!retainedNames.has(table) && !historicalTables.has(table) && !table.startsWith("event_search_")) {
      throw new Error(`Unknown database table ${table}; refusing to discard unrecognized data`);
    }
  }
  return tables;
}

async function prepareReplacement(database: LockedDatabase, tables: string[]): Promise<void> {
  const { original, temporary, retainedRows } = database;
  const empty = new BridgeStore(temporary, { history: false });
  empty.close();
  const standalone = new DatabaseSync(temporary);
  try {
    if (standalone.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") {
      throw new Error("Could not prepare a standalone metadata replacement");
    }
  } finally { standalone.close(); }

  original.prepare("ATTACH DATABASE ? AS compacted").run(temporary);
  for (const table of retainedTables) {
    if (!tables.includes(table)) { retainedRows[table] = 0; continue; }
    const available = new Set(original.prepare(`PRAGMA main.table_info(${identifier(table)})`).all().map((row) => String(row.name)));
    const columns = original.prepare(`PRAGMA compacted.table_info(${identifier(table)})`).all()
      .map((row) => String(row.name)).filter((column) => available.has(column));
    if (!columns.length) throw new Error(`No compatible columns in retained table ${table}`);
    const names = columns.map(identifier).join(",");
    original.exec(`INSERT INTO compacted.${identifier(table)} (${names}) SELECT ${names} FROM main.${identifier(table)}`);
    retainedRows[table] = Number(original.prepare(`SELECT COUNT(*) AS count FROM main.${identifier(table)}`).get()?.count);
  }
  // EXCLUSIVE locking mode retains the source lock after COMMIT and through rename.
  original.exec("COMMIT");
  original.exec("DETACH DATABASE compacted");

  const normalized = new BridgeStore(temporary, { history: false });
  normalized.close();
  const replacement = new DatabaseSync(temporary);
  try {
    if (replacement.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") {
      throw new Error("Compacted metadata is still using a write-ahead log");
    }
    for (const table of retainedTables) {
      if (Number(replacement.prepare(`SELECT COUNT(*) AS count FROM ${identifier(table)}`).get()?.count) !== retainedRows[table]) {
        throw new Error(`Retained row count changed for ${table}; the original database was kept`);
      }
    }
    replacement.exec("PRAGMA temp_store=MEMORY; VACUUM");
    if (replacement.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Compacted metadata failed SQLite integrity checking");
  } finally { replacement.close(); }
  await removeEmptySidecars(temporary);
  const descriptor = await open(temporary, "r");
  try { await descriptor.sync(); } finally { await descriptor.close(); }
}

/** Copy offline databases under retained source locks, then switch their location. */
export async function migrateStorage(home: string, target: string): Promise<{ directory: string; databases: string[] }> {
  if (!isAbsolute(target)) throw new Error("Storage migration requires an absolute destination");
  if (process.env.ERGA_STORAGE_HOME !== undefined || process.env.ABR_STORAGE_HOME !== undefined) {
    throw new Error("Unset ERGA_STORAGE_HOME and ABR_STORAGE_HOME before persisting a storage migration");
  }
  await requirePrivate(home, true);
  const configured = await storageHome(home);
  if ((await lstat(configured)).isSymbolicLink()) throw new Error("Refusing to migrate through a symlinked storage directory");
  await requirePrivate(configured, true);
  const source = await realpath(configured);
  await mkdir(target, { recursive: true, mode: 0o700 });
  if ((await lstat(target)).isSymbolicLink()) throw new Error("Refusing a symlinked storage destination");
  await requirePrivate(target, true);
  const directory = await realpath(target);
  if (source === directory) return { directory, databases: [] };
  const paths: DatabasePath[] = [];
  for (const database of ["server.sqlite", "daemon.sqlite"] as const) {
    for (const suffix of ["", "-wal", "-shm", "-journal", ".writer.sqlite", ".writer.sqlite-journal"]) {
      if (await fileExists(join(directory, database + suffix))) throw new Error(`Destination already contains ${database + suffix}; nothing was replaced`);
    }
    const path = join(source, database);
    if (!await fileExists(path)) continue;
    const identity = await lstat(path);
    if (!identity.isFile() || identity.isSymbolicLink()) throw new Error("Refusing a nonregular or symlinked source database");
    await requirePrivate(path, false);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (await fileExists(path + suffix) && !(await lstat(path + suffix)).isFile()) throw new Error("Refusing a nonregular SQLite sidecar");
    }
    paths.push({ database, path, identity });
  }
  const locked: LockedDatabase[] = [], installed: string[] = [];
  let configuredTarget = false;
  try {
    for (const path of paths) locked.push(await lockDatabase(path));
    for (const database of locked) {
      await checkIdentity(database);
      database.original.exec("COMMIT");
      const destination = join(directory, database.database);
      await copyFile(database.path, destination, constants.COPYFILE_EXCL);
      installed.push(destination);
      await chmod(destination, 0o600);
      const copied = new DatabaseSync(destination, { readOnly: true });
      try {
        if (copied.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Migrated database failed integrity checking");
        for (const row of database.original.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
          const table = identifier(String(row.name));
          const expected = database.original.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count;
          if (copied.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count !== expected) throw new Error("Migrated database row counts differ");
        }
      } finally { copied.close(); }
      const descriptor = await open(destination, "r");
      try { await descriptor.sync(); } finally { await descriptor.close(); }
    }
    const descriptor = await open(directory, "r");
    try { await descriptor.sync(); } finally { await descriptor.close(); }
    // Once switching is attempted, retain verified copies even if directory sync fails.
    configuredTarget = true;
    await setStorageHome(directory, home);
    return { directory, databases: locked.map(database => database.database) };
  } finally {
    for (const database of locked) database.original.close();
    if (!configuredTarget) {
      for (const path of installed) await unlink(path);
    }
  }
}

export async function compactStorage(home: string, options: { dropHistory: boolean }): Promise<StorageCompaction[]> {
  if (!options.dropHistory) throw new Error("Compaction permanently deletes erga-only history; explicit --drop-history confirmation is required");
  if ((await lstat(home)).isSymbolicLink()) throw new Error("Refusing to compact through a symlinked erga home");
  await requirePrivate(home, true);
  const configured = await storageHome(home);
  if ((await lstat(configured)).isSymbolicLink()) throw new Error("Refusing to compact through a symlinked storage directory");
  await requirePrivate(configured, true);
  const directory = await realpath(configured);
  const paths: DatabasePath[] = [];
  for (const database of ["server.sqlite", "daemon.sqlite"] as const) {
    const path = join(directory, database);
    if (await fileExists(path)) {
      const identity = await lstat(path);
      if (identity.isSymbolicLink()) throw new Error("Refusing to replace a symlinked erga database");
      await requirePrivate(path, false);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        if (await fileExists(`${path}${suffix}`) && !(await lstat(`${path}${suffix}`)).isFile()) {
          throw new Error("Refusing a symlinked or nonregular SQLite sidecar");
        }
      }
      paths.push({ database, path, identity });
    }
  }
  const locked: LockedDatabase[] = [];
  try {
    for (const path of paths) locked.push(await lockDatabase(path));
    const tables = locked.map((database) => retainedSourceTables(database.original));
    for (const [index, database] of locked.entries()) await prepareReplacement(database, tables[index]!);
    for (const database of locked) await checkIdentity(database);
    const results: StorageCompaction[] = [];
    for (const database of locked) {
      await checkIdentity(database);
      await rename(database.temporary, database.path);
      const descriptor = await open(directory, "r");
      try { await descriptor.sync(); } finally { await descriptor.close(); }
      results.push({
        database: database.database, beforeBytes: database.beforeBytes,
        afterBytes: (await stat(database.path)).size, retainedRows: database.retainedRows,
      });
    }
    return results;
  } finally {
    for (const database of locked) database.original.close();
    for (const { temporary } of locked) {
      for (const candidate of [temporary, `${temporary}-wal`, `${temporary}-shm`, `${temporary}-journal`]) {
        try { await unlink(candidate); } catch (error) { if (!gone(error)) throw error; }
      }
    }
  }
}
