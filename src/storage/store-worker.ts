import { parentPort, workerData } from "node:worker_threads";
import { chmodSync, existsSync, lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BridgeStore } from "./store.js";
import { CommandConflictError, PendingInputError, isReceiptRead, type MetadataChange, type ResultWrite, type StoreCall } from "./store-protocol.js";
import { SpaceError } from "./space-domain.js";
import { FocusError } from "./focus-domain.js";
import { checkSpaceFence, type SpaceFence } from "./space-store.js";

const port = parentPort;
if (!port) throw new Error("Metadata worker requires a parent");
const { path, writeGate, readOnly = false } = workerData as { path: string; writeGate?: SharedArrayBuffer; readOnly?: boolean };
let lock: DatabaseSync | undefined, store: BridgeStore | undefined, failed = false, commandsChanged = false;
let spacesChanged = false;
let focusChanged = false;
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
function execute(call: StoreCall, id: number, deadline: number): unknown {
  const db = store!;
  const check = (fence?: SpaceFence) => () => {
    gate();
    if (Date.now() >= deadline) throw new SpaceError(503, "Space transaction expired before completion.");
    checkSpaceFence(fence);
  };
  switch (call.method) {
    case "focusGet": return db.focus.get();
    case "focusReplay": return db.focus.replay(...call.args);
    case "focusWrite": return db.focus.write(call.args[0], check(call.args[1]));
    case "focusAgentRead": return db.focus.agentRead(call.args[0], check(call.args[1]));
    case "spaceList": return db.space.list();
    case "spaceCreate": return db.space.create(...call.args, check());
    case "spaceGet": return db.space.get(...call.args);
    case "spaceOperations": return db.space.operations(...call.args, check());
    case "spaceGrant": return db.space.grant(call.args[0], call.args[1], check(call.args[2]));
    case "spaceRevoke": return db.space.revoke(...call.args, check());
    case "spaceAgentRead": return db.space.agentRead(call.args[0], check(call.args[1]));
    case "spaceAgentOperations": return db.space.agentOperations(call.args[0], call.args[1], check(call.args[2]));
    case "setAlias": return db.setAlias(...call.args);
    case "setProjectColor": return db.setProjectColor(...call.args);
    case "setReadMarker": return db.setReadMarker(...call.args);
    case "setFavorite": return db.setFavorite(...call.args);
    case "command": return db.command(...call.args);
    case "commandReceipt": return db.commandReceipt(...call.args);
    case "claimCommand": {
      const result = db.claimCommand(...call.args, gate);
      if (result.created) claims.set(id, call.args[0].id);
      return result;
    }
    case "addCommand": return db.addCommand(...call.args);
    case "setResult": return db.setResult(...call.args);
    case "markUnconfirmed": db.markUnconfirmed(new Set(call.args[0]), call.args[1]); return;
    case "resultPage": return db.resultPage(...call.args);
    case "connectionDelivery": return db.connectionDelivery(...call.args);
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
    if (change.type === "spaces") spacesChanged = true;
    if (change.type === "focus") focusChanged = true;
  });
} catch (error) {
  failed = true;
  try { store?.close(); } finally { release(); }
  port.postMessage({ type: "failed", reason: error instanceof WriterBusyError ? "writer_busy" : "storage_unavailable" });
}
port.on("message", (message: { type: string; id: number; changes?: MetadataChange[]; call?: StoreCall; deadline?: number; writes?: ResultWrite[] }) => {
  try {
    commandsChanged = false;
    spacesChanged = false;
    focusChanged = false;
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
      let result: unknown, error: { status: SpaceError["status"]; message: string } | undefined;
      try {
        if (readOnly) gate();
        result = execute(message.call, message.id, message.deadline);
      }
      catch (cause) {
        error = cause instanceof SpaceError || cause instanceof FocusError ? { status: cause.status, message: cause.message }
          : cause instanceof CommandConflictError ? { status: 409, message: cause.message }
          : cause instanceof PendingInputError ? { status: 429, message: cause.message }
          : { status: 503, message: "Metadata operation failed. Check disk health and permissions; nothing was retried." };
        if (error.status === 503 && !(cause instanceof SpaceError)) console.error(`[abr-store] database operation failed: method=${message.call.method}`,
          cause instanceof Error ? cause.name : "unknown error",
          cause instanceof Error && "errcode" in cause ? cause.errcode : "");
      }
      const expired = Date.now() >= message.deadline;
      if (expired) cancel(message.id);
      port.postMessage({ type: "result", id: message.id, result, error, expired, commandsChanged, spacesChanged, focusChanged,
        ...(commandsChanged ? { pendingBytes: store!.pendingPayloadBytes() } : {}) });
    } else throw new Error("Invalid metadata worker request");
  } catch {
    failed = true; port.postMessage({ type: "failed" });
  }
});
