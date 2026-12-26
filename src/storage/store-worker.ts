import { parentPort, workerData } from "node:worker_threads";
import { chmodSync, existsSync, lstatSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BridgeStore } from "./store.js";
import { CommandConflictError, PendingInputError, isReceiptRead, type MetadataChange, type ResultWrite, type StoreCall } from "./store-protocol.js";

const port = parentPort;
if (!port) throw new Error("Metadata worker requires a parent");
const { path, writeGate, readOnly = false } = workerData as { path: string; writeGate?: SharedArrayBuffer; readOnly?: boolean };
let lock: DatabaseSync | undefined, store: BridgeStore | undefined, failed = false, commandsChanged = false;
const claims = new Map<number, string>();
class WriterBusyError extends Error {}
function acquire() {
  if (path === ":memory:") return;
  const filename = `${path}.writer.sqlite`;
  if (existsSync(filename)) {
    const info = lstatSync(filename);
    if (!info.isFile() || info.isSymbolicLink() || process.getuid && info.uid !== process.getuid()) throw new Error("Invalid metadata writer lock");
  }
  lock = new DatabaseSync(filename); chmodSync(filename, 0o600);
  // The separate OS-backed lock excludes duplicate writers without blocking readers.
  try { lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE"); }
  catch (error) {
    if (error instanceof Error && "errcode" in error && (error.errcode === 5 || error.errcode === 6)) throw new WriterBusyError();
    throw error;
  }
}
function release() { lock?.close(); lock = undefined; }
function gate() { if (writeGate) Atomics.wait(new Int32Array(writeGate), 0, 1); }
function cancel(id: number) {
  const commandId = claims.get(id);
  if (!commandId) return;
  const saved = store!.commandReceipt(commandId);
  if (saved?.result.status === "queued") store!.setResult({ ...saved.result, status: "delivery_unknown",
    error: "Durable command claim was not confirmed before timeout; no dispatch or automatic retry." });
  claims.delete(id);
}
function execute(call: StoreCall, id: number): unknown {
  const db = store!;
  switch (call.method) {
    case "addInbox": return db.addInbox(...call.args);
    case "inbox": return db.inbox(...call.args);
    case "changeInbox": return db.changeInbox(...call.args);
    case "getProject": return db.getProject(...call.args);
    case "syncProject": return db.syncProject(...call.args);
    case "patchProject": return db.patchProject(...call.args);
    case "readProject": return db.readProject(...call.args);
    case "linkIssueSession": return db.linkIssueSession(...call.args);
    case "setProject": return db.setProject(...call.args);
    case "setProjectFile": {
      const staged: StoreCall = JSON.parse(readFileSync(call.args[0], "utf8"));
      if (staged.method === "patchProject") return db.patchProject(...staged.args);
      if (staged.method !== "setProject") throw new Error("Invalid project snapshot");
      return db.setProject(...staged.args);
    }
    case "setAlias": return db.setAlias(...call.args);
    case "setProjectColor": return db.setProjectColor(...call.args);
    case "setReadMarker": return db.setReadMarker(...call.args);
    case "setMessagePin": return db.setMessagePin(...call.args);
    case "setFavorite": return db.setFavorite(...call.args);
    case "command": return db.command(...call.args);
    case "commandReceipt": return db.commandReceipt(...call.args);
    case "claimCommand": {
      const result = db.claimCommand(...call.args, gate);
      if (result.created) claims.set(id, call.args[0].id);
      return result;
    }
    case "claimPermission": gate(); return db.claimPermission(...call.args);
    case "addCommand": return db.addCommand(...call.args);
    case "setResult": return db.setResult(...call.args);
    case "markUnconfirmed": db.markUnconfirmed(new Set(call.args[0]), call.args[1]); return;
    case "resultPage": return db.resultPage(...call.args);
    case "connectionDelivery": return db.connectionDelivery(...call.args);
    case "pendingTeams": return db.pendingTeams();
    case "enqueueTeams": return db.enqueueTeams(...call.args, gate);
    case "finishTeams": return db.finishTeams(...call.args);
    case "claimConnectionDelivery": return db.claimConnectionDelivery(...call.args, gate);
    case "settleConnectionDelivery": return db.settleConnectionDelivery(...call.args);
    case "setAnnotations": return db.setAnnotations(...call.args);
    case "saveBrowserSession": return db.saveBrowserSession(...call.args);
    case "revokeBrowserSession": return db.revokeBrowserSession(...call.args);
    case "flush": return;
  }
}
try {
  if (readOnly) {
    store = new BridgeStore(path, { history: false, readOnly: true });
    port.postMessage({ type: "ready" });
  } else {
    acquire(); store = new BridgeStore(path, { history: false });
    store.recoverPending(); store.pruneExpiredBrowserSessions();
    port.postMessage({ type: "ready", snapshot: store.realtimeSnapshot() });
  }
  store.onChange(change => {
    if (change.type === "commands") commandsChanged = true;
  });
} catch (error) {
  failed = true;
  try { store?.close(); } finally { release(); }
  port.postMessage({ type: "failed", reason: error instanceof WriterBusyError ? "writer_busy" : "storage_unavailable" });
}
port.on("message", (message: { type: string; id: number; changes?: MetadataChange[]; call?: StoreCall; deadline?: number; writes?: ResultWrite[] }) => {
  try {
    commandsChanged = false;
    if (message.type === "close") {
      for (const id of claims.keys()) cancel(id);
      try { store?.close(); } finally { release(); }
      port.postMessage({ type: "closed" }); port.close();
    } else if (failed) throw new Error("Storage is unavailable");
    else if (readOnly && (message.type !== "call" || !message.call || !isReceiptRead(message.call.method))) {
      throw new Error("Receipt reader rejected a mutation");
    }
    else if (message.type === "ack" || message.type === "cancel") {
      if (message.type === "cancel") cancel(message.id);
      else claims.delete(message.id);
      if (commandsChanged) port.postMessage({ type: "notice", commandsChanged, pendingBytes: store!.pendingPayloadBytes() });
    } else if (message.type === "metadata" && message.changes) {
      store!.saveRealtime(message.changes, gate);
      port.postMessage({ type: "result", id: message.id });
    } else if (message.type === "results" && message.writes) {
      gate();
      const results = store!.setResults(message.writes);
      port.postMessage({ type: "result", id: message.id, results, commandsChanged,
        ...(commandsChanged ? { pendingBytes: store!.pendingPayloadBytes() } : {}) });
    } else if (message.type === "call" && message.call && message.deadline) {
      if (Date.now() >= message.deadline) {
        port.postMessage({ type: "result", id: message.id, expired: true, error: { status: 503, message: "Metadata operation expired before execution." } }); return;
      }
      let result: unknown, error: { status: 409 | 429 | 503; message: string } | undefined;
      try {
        if (readOnly) gate();
        result = execute(message.call, message.id);
      }
      catch (cause) {
        error = cause instanceof CommandConflictError ? { status: 409, message: cause.message }
          : cause instanceof PendingInputError ? { status: 429, message: cause.message }
          : { status: 503, message: "Metadata operation failed. Check disk health and permissions; nothing was retried." };
        if (error.status === 503) console.error(`[erga-store] database operation failed: method=${message.call.method}`,
          cause instanceof Error ? cause.name : "unknown error",
          cause instanceof Error && "errcode" in cause ? cause.errcode : "");
      }
      const expired = Date.now() >= message.deadline;
      if (expired) cancel(message.id);
      port.postMessage({ type: "result", id: message.id, result, error, expired, commandsChanged,
        ...(commandsChanged ? { pendingBytes: store!.pendingPayloadBytes() } : {}) });
    } else throw new Error("Invalid metadata worker request");
  } catch {
    failed = true; port.postMessage({ type: "failed" });
  }
});
