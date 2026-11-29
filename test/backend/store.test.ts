import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeStore } from "../../dist/storage/store.js";
import { commandResult, existingCommand } from "../../dist/sessions/commands.js";
import { websocketUrl } from "../../dist/shared/transport.js";
import type { BridgeEvent, Command } from "../../dist/protocol.js";

test("event persistence deduplicates IDs and provides stable pagination", () => {
  const store = new BridgeStore(":memory:");
  try {
    const event: BridgeEvent = { id: randomUUID(), sessionId: "s", generation: "g", type: "assistant.message",
      timestamp: new Date().toISOString(), data: { content: "<script>not HTML</script>" } };
    assert.equal(store.addEvent(event), true);
    assert.equal(store.addEvent(event), false);
    assert.throws(() => store.addEvent({ ...event, data: { content: "changed" } }), /different content/);
    const page = store.events("s");
    assert.equal(page.length, 1);
    assert.equal(page[0]?.event.data.content, event.data.content);
    assert.equal(store.events("s", page[0]!.sequence).length, 0);
    assert.equal(store.pendingEvents().length, 1);
    store.acknowledge(event.id);
    assert.equal(store.pendingEvents().length, 0);
  } finally { store.close(); }
});

test("command IDs cannot be reused for different work; restart does not retry ambiguous delivery", () => {
  const store = new BridgeStore(":memory:");
  try {
    const command: Command = { id: randomUUID(), sessionId: "s", generation: "g", kind: "prompt", text: "hello" };
    store.addCommand(command, commandResult(command, "queued"));
    assert.equal(existingCommand(store, command)?.status, "queued");
    assert.throws(() => existingCommand(store, { ...command, text: "different" }), /different content/);
    store.recoverPending();
    assert.equal(store.command(command.id)?.result.status, "delivery_unknown");
  } finally { store.close(); }
});

test("receipt batches isolate invalid targets, skip expired updates and notify only after commit", async () => {
  const home = await mkdtemp(join(tmpdir(), "abr-receipt-batch-")), path = join(home, "metadata.sqlite");
  const store = new BridgeStore(path, { history: false }), reader = new DatabaseSync(path, { readOnly: true });
  try {
    const commands: Command[] = Array.from({ length: 4 }, () => ({ id: randomUUID(), sessionId: "s", generation: "g", kind: "interrupt" }));
    for (const command of commands) store.addCommand(command, commandResult(command, "accepted"));
    let notices = 0, observed: string[] = [];
    store.onChange(change => {
      if (change.type !== "commands") return;
      notices++;
      observed = commands.map(command => JSON.parse(String(reader.prepare("SELECT result FROM commands WHERE id=?").get(command.id)!.result)).status);
    });
    const writes = commands.map((command, id) => ({ id, deadline: Date.now() + 10000, result: commandResult(command, "completed") }));
    writes[1]!.result.sessionId = "wrong-session";
    writes[2]!.deadline = 0;
    const outcomes = store.setResults(writes);
    assert.equal(notices, 1);
    assert.equal(outcomes[0]?.result, true);
    assert.equal(outcomes[1]?.error?.status, 503);
    assert.equal(outcomes[2]?.expired, true);
    assert.equal(outcomes[3]?.result, true);
    assert.deepEqual(commands.map(command => store.commandReceipt(command.id)?.result.status), ["completed", "accepted", "accepted", "completed"]);
    assert.deepEqual(observed, ["completed", "accepted", "accepted", "completed"]);
    store.setResults([writes[0]!, writes[3]!]);
    assert.equal(notices, 1, "duplicate receipts do not emit extra notifications");
  } finally { reader.close(); store.close(); await rm(home, { recursive: true, force: true }); }
});

test("a receipt batch rolls back every update and emits no notification when commit fails", async () => {
  const home = await mkdtemp(join(tmpdir(), "abr-receipt-rollback-")), path = join(home, "metadata.sqlite");
  const store = new BridgeStore(path, { history: false }), setup = new DatabaseSync(path);
  try {
    const commands: Command[] = Array.from({ length: 2 }, () => ({ id: randomUUID(), sessionId: "s", generation: "g", kind: "interrupt" }));
    for (const command of commands) store.addCommand(command, commandResult(command, "accepted"));
    setup.exec(`CREATE TABLE receipt_guard(id TEXT PRIMARY KEY);
      CREATE TABLE receipt_check(id TEXT REFERENCES receipt_guard(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER receipt_failure AFTER UPDATE ON commands BEGIN INSERT INTO receipt_check(id) VALUES(NEW.id); END;`);
    let notices = 0;
    store.onChange(() => notices++);
    const writes = commands.map((command, id) => ({ id, deadline: Date.now() + 10000, result: commandResult(command, "completed") }));
    assert.throws(() => store.setResults(writes), /FOREIGN KEY constraint failed/);
    assert.deepEqual(commands.map(command => store.commandReceipt(command.id)?.result.status), ["accepted", "accepted"]);
    assert.equal(notices, 0);
  } finally { setup.close(); store.close(); await rm(home, { recursive: true, force: true }); }
});

test("an automatic SQLite rollback stops the receipt batch before any later update", async () => {
  const home = await mkdtemp(join(tmpdir(), "abr-receipt-abort-")), path = join(home, "metadata.sqlite");
  const store = new BridgeStore(path, { history: false }), setup = new DatabaseSync(path);
  try {
    const commands: Command[] = Array.from({ length: 3 }, () => ({ id: randomUUID(), sessionId: "s", generation: "g", kind: "interrupt" }));
    for (const command of commands) store.addCommand(command, commandResult(command, "accepted"));
    setup.exec(`CREATE TRIGGER receipt_failure BEFORE UPDATE ON commands WHEN NEW.id='${commands[1]!.id}'
      BEGIN SELECT RAISE(ROLLBACK, 'receipt write aborted'); END;`);
    let notices = 0;
    store.onChange(() => notices++);
    assert.throws(() => store.setResults(commands.map((command, id) => ({
      id, deadline: Date.now() + 10000, result: commandResult(command, "completed"),
    }))), /receipt write aborted/);
    assert.deepEqual(commands.map(command => store.commandReceipt(command.id)?.result.status), ["accepted", "accepted", "accepted"]);
    assert.equal(notices, 0);
  } finally { setup.close(); store.close(); await rm(home, { recursive: true, force: true }); }
});

test("the durable outbox scans only its partial pending index after acknowledgements and restart", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-outbox-"));
  const path = join(home, "bridge.sqlite");
  let store = new BridgeStore(path);
  context.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const events: BridgeEvent[] = Array.from({ length: 1002 }, (_, index) => ({
    id: randomUUID(), sessionId: "s", generation: "g", type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: `Recorded message ${index}`, padding: "x".repeat(4096) },
  }));
  store.addEvents(events);
  for (const event of events.slice(0, 1000)) store.acknowledge(event.id);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT e.body FROM events e INDEXED BY events_pending
      JOIN event_projection p ON p.sequence=e.sequence
      WHERE e.delivered=0 AND p.type<>'terminal.snapshot' ORDER BY e.sequence LIMIT 200`).all();
    assert.match(plan.map((row) => row.detail).join(" "), /USING INDEX events_pending/);
  } finally { db.close(); }
  assert.deepEqual(store.pendingEvents().map((event) => event.id), events.slice(-2).map((event) => event.id));
  store.close();
  store = new BridgeStore(path);
  store.acknowledge(events[1001]!.id);
  assert.equal(store.pendingEvents(1)[0]?.id, events[1000]!.id);
  store.acknowledge(events[1000]!.id);
  assert.equal(store.pendingEvents().length, 0);
});

test("legacy pending terminal snapshots stay archived without blocking SDK outbox replay", () => {
  const store = new BridgeStore(":memory:");
  try {
    const event = (type: string): BridgeEvent => ({
      id: randomUUID(), sessionId: "s", generation: "g", type,
      timestamp: new Date().toISOString(), data: { content: "legacy content" },
    });
    const legacy = Array.from({ length: 250 }, () => event("terminal.snapshot"));
    const sdk = event("assistant.message");
    store.addEvents([...legacy, sdk]);
    assert.deepEqual(store.pendingEvents(1).map((item) => item.id), [sdk.id]);
    store.acknowledge(sdk.id);
    assert.deepEqual(store.pendingEvents(), []);
    assert.equal(store.history("s", { view: "terminal", limit: 500 }).events.length, legacy.length);
  } finally { store.close(); }
});

test("startup checks covering indexes and repairs paged projection gaps in every recorded session", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-startup-"));
  const path = join(home, "bridge.sqlite");
  let store = new BridgeStore(path);
  const db = new DatabaseSync(path);
  context.after(async () => { db.close(); store.close(); await rm(home, { recursive: true, force: true }); });
  const events: BridgeEvent[] = Array.from({ length: 1000 }, (_, index) => ({
    id: randomUUID(), sessionId: index % 5 === 0 ? "second-session" : "first-session",
    generation: index < 500 ? "old" : "current", type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: `Recorded message ${index}`, padding: "x".repeat(4096) },
  }));
  store.addEvents(events);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT e.sequence FROM events e INDEXED BY events_session
    LEFT JOIN event_projection p INDEXED BY event_projection_session
      ON p.session_id=e.session_id AND p.sequence=e.sequence
    WHERE e.session_id=? AND e.sequence>? AND p.sequence IS NULL ORDER BY e.sequence LIMIT 200`).all("first-session", 0);
  const details = plan.map((row) => row.detail).join(" ");
  assert.match(details, /SEARCH e USING COVERING INDEX events_session/);
  assert.match(details, /SEARCH p USING COVERING INDEX event_projection_session/);
  assert.doesNotMatch(details, /SCAN|TEMP B-TREE/);
  const retained = db.prepare("SELECT sequence,compact_body FROM event_projection WHERE sequence%2=1 ORDER BY sequence").all();
  const gaps = db.prepare("SELECT sequence,search_text FROM event_projection WHERE sequence%2=0 ORDER BY sequence").all();
  const removeSearch = db.prepare("INSERT INTO event_search(event_search,rowid,search_text) VALUES('delete',?,?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of gaps) removeSearch.run(Number(row.sequence), String(row.search_text));
    db.exec("DELETE FROM event_projection WHERE sequence%2=0; COMMIT;");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  store.close();
  store = new BridgeStore(path);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM event_projection").get()?.count, 1000);
  assert.deepEqual(db.prepare("SELECT sequence,compact_body FROM event_projection WHERE sequence%2=1 ORDER BY sequence").all(), retained);
  assert.deepEqual(db.prepare("SELECT sequence,search_text FROM event_projection WHERE sequence%2=0 ORDER BY sequence").all(), gaps);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM event_search WHERE event_search MATCH 'Recorded'").get()?.count, 1000);
  assert.deepEqual(db.prepare("SELECT body FROM events ORDER BY sequence").all().map((row) => JSON.parse(String(row.body))), events);
  store.close();
  store = new BridgeStore(path);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM event_projection").get()?.count, 1000);
});

test("remote clients require TLS and reject credentials embedded in URLs", () => {
  assert.equal(websocketUrl("http://127.0.0.1:7789", "/bridge/daemon"), "ws://127.0.0.1:7789/bridge/daemon");
  assert.equal(websocketUrl("https://bridge.example", "/bridge/daemon"), "wss://bridge.example/bridge/daemon");
  assert.throws(() => websocketUrl("http://bridge.example", "/"), /HTTPS/);
  assert.throws(() => websocketUrl("https://user:password@bridge.example", "/"), /credentials/);
  assert.throws(() => websocketUrl("https://bridge.example/prefix", "/"), /without a path/);
});

test("HTTP daemon origins preserve URL validation without relaxing other remote clients", () => {
  const options = { allowRemoteHttp: true };
  assert.equal(websocketUrl("http://192.0.2.10:7789", "/bridge/daemon", options), "ws://192.0.2.10:7789/bridge/daemon");
  assert.equal(websocketUrl("ws://bridge.example:7789", "/bridge/daemon", options), "ws://bridge.example:7789/bridge/daemon");
  assert.equal(websocketUrl("https://bridge.example", "/bridge/daemon", options), "wss://bridge.example/bridge/daemon");
  for (const path of ["/", "/bridge/browser", "/bridge/extension"]) {
    assert.throws(() => websocketUrl("http://bridge.example", path, options), /HTTPS/);
  }
  for (const url of ["http://user:password@bridge.example", "http://bridge.example?token=secret", "http://bridge.example#token"]) {
    assert.throws(() => websocketUrl(url, "/bridge/daemon", options), /credentials, queries or fragments/);
  }
  assert.throws(() => websocketUrl("http://bridge.example/prefix", "/bridge/daemon", options), /without a path/);
  assert.throws(() => websocketUrl("ftp://bridge.example", "/bridge/daemon", options), /protocol/);
});

test("history loads recent generation-specific messages and pages backwards without replaying an entire session", () => {
  const store = new BridgeStore(":memory:");
  try {
    for (let i = 1; i <= 1200; i++) {
      store.addEvent({
        id: randomUUID(), sessionId: "long-session", generation: i <= 100 ? "old" : "current",
        type: i % 2 === 0 ? "assistant.message" : "tool.execution_complete",
        timestamp: new Date().toISOString(), data: { content: `event ${i}` },
      });

    }
    const latest = store.history("long-session", { tail: true, limit: 100, generation: "current", view: "conversation" });
    assert.equal(latest.events.length, 100);
    assert.equal(latest.events[0]?.event.data.content, "event 1002");
    assert.equal(latest.events.at(-1)?.event.data.content, "event 1200");
    assert.equal(latest.hasEarlier, true);
    assert.equal(latest.hasMore, false);
    const older = store.history("long-session", { before: latest.oldestCursor!, limit: 100, generation: "current", view: "conversation" });
    assert.equal(older.events.at(-1)?.event.data.content, "event 1000");
    assert.ok(older.events.every((entry) => entry.sequence < latest.oldestCursor!));
    const fresh = store.history("long-session", { after: latest.cursor, generation: "current", view: "conversation" });
    assert.equal(fresh.events.length, 0);
    assert.equal(fresh.cursor, latest.cursor);
    const missing = store.history("long-session", { tail: true, generation: "missing" });
    assert.equal(missing.oldestCursor, null);
    assert.equal(missing.hasEarlier, false);
  } finally { store.close(); }
});

test("visible history and user-message indexing retain logical history across connections", () => {
  const store = new BridgeStore(":memory:");
  try {
    const put = (generation: string, type: string, data: Record<string, unknown>) =>
      store.addEvent({ id: randomUUID(), sessionId: "s", generation, type, timestamp: new Date().toISOString(), data });
    put("old", "user.message", { content: "Earlier question" });
    put("old", "assistant.message", { content: "", toolRequests: [{ name: "bash" }] });
    put("new", "user.message", { content: "Automated", source: "agent-worker" });
    put("new", "user.message", { content: "Subagent instructions", agentId: "worker-1" });
    put("new", "user.message", { content: "", attachmentCount: 1 });
    put("new", "assistant.message", { content: "Public answer" });
    assert.equal(store.history("s", { visible: true }).events.length, 5);
    const users = store.history("s", { view: "user", visible: true, tail: true });
    assert.equal(users.events.length, 2);
    assert.equal(users.events[0]?.event.generation, "old");
    const previous = store.history("s", { view: "user", visible: true, before: users.events[1]!.sequence, limit: 1 });
    assert.equal(previous.events[0]?.event.data.content, "Earlier question");
    assert.equal(store.history("s", { generation: "new", view: "user", visible: true }).events.length, 1);
  } finally { store.close(); }
});
