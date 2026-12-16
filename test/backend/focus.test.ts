import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { BridgeStore } from "../../dist/storage/store.js";
import { FocusCoordinator, focusAutoSessionDelta, focusDelta } from "../../dist/sessions/focus-coordinator.js";
import { startDaemon } from "../../dist/daemon.js";
import { startServer } from "../../dist/server.js";
import { initialize } from "../../dist/shared/config.js";
import { sessionKey, type Session } from "../../dist/protocol.js";
import { focusDocSchema, type FocusDoc, type FocusOperation } from "../../dist/protocol/focus-protocol.js";
import { createFocusTools } from "../../extensions/copilot/focus-tools.mjs";
import { startBridge } from "../../extensions/copilot/runtime.mjs";

const request = (baseRevision: number) => ({ requestId: id(), baseRevision });
const batch = (baseRevision: number, ...operations: FocusOperation[]) => ({ ...request(baseRevision), operations });
const status = (n: number) => (e: unknown) => e instanceof Error && "status" in e && e.status === n;
const session = (nativeSessionId: string): Session => ({ id: sessionKey("host", "extension", nativeSessionId), nativeSessionId,
  machineId: "host", generation: "one", adapter: "extension", connected: true, cwd: "/", title: nativeSessionId,
  updatedAt: new Date().toISOString(), activity: "idle", capabilities: { read: true, prompt: true, interrupt: true, terminal: false, focusTools: true } });

test("Focus task tree, links and receipts commit atomically; removing a parent preserves its children", t => {
  const store = new BridgeStore(":memory:", { history: false }); t.after(() => store.close());
  const a = session("a"), b = session("b"); store.putSession(a); store.putSession(b);
  const parent = { id: id(), title: "Root" }, child = { id: id(), parentId: parent.id, title: "Child" };
  const create = batch(0, { type: "add_task", task: parent }, { type: "add_task", task: child });
  let notices = 0; store.onChange(c => { if (c.type === "focus") notices++; });
  const owner = (input: ReturnType<typeof batch>) => store.focus.write({ kind: "owner", input }).doc;
  assert.equal(owner(create).tasks[1]?.pinned, true);
  assert.equal(owner(create).revision, 1); assert.equal(notices, 1);
  assert.throws(() => owner({ ...create, baseRevision: 1 }), status(409));
  assert.throws(() => owner({ ...create, requestId: id() }), status(409));
  assert.throws(() => owner(batch(1, { type: "update_task", taskId: parent.id, patch: { parentId: child.id } })), status(400));
  const link = (taskId: string, sessionId: string): FocusOperation => ({ type: "link_session", taskId,
    link: { id: id(), sessionId, evidenceRef: { messageId: "public-message" } } });
  const linked = owner(batch(1, link(parent.id, a.id), link(parent.id, b.id), link(child.id, a.id)));
  assert.equal(linked.links.length, 3);
  assert.throws(() => owner(batch(2, link(child.id, a.id))), status(409));
  const removed = owner(batch(2, { type: "unlink_session", linkId: linked.links[0]!.id }, { type: "remove_task", taskId: parent.id }));
  assert.equal(removed.tasks.length, 1); assert.equal(removed.tasks[0]?.parentId, undefined);
  assert.deepEqual(removed.links.map(l => l.taskId), [child.id]); assert.equal(notices, 3);
  assert.equal("focus" in store.realtimeSnapshot(), false);
});

test("Only a bound generation can propose; owner resolves decisions and invalidates overlapping patches only", t => {
  const store = new BridgeStore(":memory:", { history: false }); t.after(() => store.close());
  const s = session("agent"), other = session("other"); store.putSession(s); store.putSession(other);
  const binding = { sessionId: s.id, generation: s.generation }, taskId = id();
  const owner = (...ops: FocusOperation[]) => store.focus.write({ kind: "owner", input: batch(store.focus.get().revision, ...ops) }).doc;
  owner({ type: "update_preferences", patch: { autoApply: false } }, { type: "add_task", task: { id: taskId, title: "Human title" } });
  assert.throws(() => store.focus.agentRead(binding), status(403));
  store.focus.write({ kind: "config", input: { ...request(1), action: "bind", ...binding } });
  const base = { taskId, title: "Suggestion", reason: "Recent work", evidenceRefs: [{ sessionId: other.id, eventId: "public" }] };
  const title = id(), next = id(), decision = id(), reject = id();
  const propose = { ...request(2), proposals: [
    { ...base, id: title, kind: "update_task" as const, patch: { title: "Coordinator title" } },
    { ...base, id: next, kind: "update_task" as const, patch: { nextStep: "Review evidence" } },
    { ...base, id: decision, kind: "decision" as const, patch: { options: ["Now", "Later"] } },
    { ...base, id: reject, kind: "update_task" as const, patch: { status: "done" as const } },
  ], comments: [{ id: id(), body: "Consider the evidence" }] };
  assert.throws(() => store.focus.write({ kind: "agent", binding: { ...binding, sessionId: other.id }, input: propose }), status(403));
  assert.throws(() => store.focus.agentRead({ ...binding, generation: "new" }), status(403));
  store.focus.write({ kind: "agent", binding, input: propose });
  assert.equal(store.focus.write({ kind: "agent", binding, input: propose }).applied, false);
  assert.equal(store.focus.agentRead(binding).tasks[0]?.title, "Human title");
  const doc = owner({ type: "update_task", taskId, patch: { title: "Owner edited" } });
  assert.deepEqual(doc.proposals.map(p => p.state), ["stale", "pending", "pending", "pending"]);
  const resolve = (proposalId: string, action: "accept" | "reject", decisionAnswer?: string): FocusOperation =>
    ({ type: "resolve_proposal", proposalId, action, decisionAnswer });
  assert.throws(() => owner(resolve(title, "accept")), status(409));
  assert.throws(() => owner(resolve(decision, "accept", "Invented option")), status(400));
  const final = owner(resolve(next, "accept"), resolve(reject, "reject"), resolve(decision, "accept", "Now"));
  assert.equal(final.tasks[0]?.nextStep, "Review evidence");
  assert.equal(final.proposals.find(p => p.id === decision)?.decisionAnswer, "Now");
  assert.equal(final.proposals.find(p => p.id === reject)?.state, "rejected");
  store.putSession({ ...s, generation: "reloaded" });
  assert.throws(() => store.focus.agentRead(binding), status(409));
});

test("Auto-apply applies task/link/memory updates directly while keeping decisions pending and protecting pinned owner memory", t => {
  const store = new BridgeStore(":memory:", { history: false }); t.after(() => store.close());
  const s = session("agent"), worker = session("worker"); store.putSession(s); store.putSession(worker);
  const binding = { sessionId: s.id, generation: s.generation };
  const owner = (...ops: FocusOperation[]) => store.focus.write({ kind: "owner", input: batch(store.focus.get().revision, ...ops) }).doc;
  const pinnedMem = id(), agentMem = id(), taskId = id(), linkId = id(), decId = id();
  owner({ type: "upsert_memory", item: { id: pinnedMem, kind: "preference", title: "Language", detail: "Use Chinese", pinned: true } });
  store.focus.write({ kind: "config", input: { ...request(1), action: "bind", ...binding } });
  const res = store.focus.write({ kind: "agent", binding, input: {
    ...request(2),
    proposals: [
      { id: id(), kind: "create_task", title: "Track training", reason: "Active run", patch: { id: taskId, title: "Q38 Training", status: "doing" },
        evidenceRefs: [{ sessionId: worker.id, excerpt: "Training started" }] },
      { id: id(), kind: "link_session", taskId, title: "Link watcher", reason: "Runs training monitor",
        patch: { id: linkId, sessionId: worker.id, role: "实验观察员" }, evidenceRefs: [{ sessionId: worker.id }] },
      { id: decId, kind: "decision", taskId, title: "Stop early?", reason: "Loss plateaued", patch: { options: ["Keep running", "Stop"] },
        evidenceRefs: [{ sessionId: worker.id }] },
    ],
    memoryOps: [
      { op: "upsert", id: agentMem, kind: "intent", title: "Current focus", detail: "Stabilize Q38 length-v1", evidenceSessionId: worker.id },
      { op: "remove", memoryId: pinnedMem },
    ],
  } }).doc;
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0]?.title, "Q38 Training");
  assert.equal(res.links.length, 1);
  assert.equal(res.links[0]?.role, "实验观察员");
  assert.equal(res.proposals.filter(p => p.state === "accepted" && p.autoApplied).length, 2);
  assert.equal(res.proposals.find(p => p.id === decId)?.state, "pending");
  assert.equal(res.memory.length, 2);
  assert.ok(res.memory.some(m => m.id === pinnedMem && m.pinned));
  assert.ok(res.memory.some(m => m.id === agentMem && m.actor === "coordinator"));
  const renamed = owner({ type: "update_link", linkId, role: "开发者" });
  assert.equal(renamed.links[0]?.role, "开发者");
  const synced = store.focus.write({ kind: "sync", binding, cursors: {}, input: request(renamed.revision) }).doc;
  assert.equal(synced.coordinator.syncing, true);
  const reset = store.focus.write({ kind: "config", input: { ...request(synced.revision), action: "reset_sync" } }).doc;
  assert.equal(reset.coordinator.syncing, false);
  assert.equal(reset.coordinator.sessionId, s.id);
});

test("Coordinator start claims one launcher receipt and only binds the returned session when it registers", async t => {
  const store = new BridgeStore(":memory:", { history: false }); store.registerMachine("host");
  const coordinator = new FocusCoordinator(store, async () => { throw Error("Unexpected prompt"); }, s => s.connected, 5);
  t.after(() => { coordinator.close(); store.close(); });
  let launches = 0;
  const input = { ...request(0), action: "start" as const, machineId: "host", cwd: "/project" };
  const doc = await coordinator.configure(input, async (machine, q) => {
    assert.equal(machine, "host"); assert.equal(q.operation, "session-open");
    if (q.operation !== "session-open") throw Error();
    launches++;
    return { operation: q.operation, id: q.id, nativeSessionId: q.id, launcher: q.launcher, cwd: q.cwd!, attach: "fixture" };
  });
  await coordinator.configure(input);
  assert.equal(launches, 1); assert.equal(doc.coordinator.generation, undefined);
  const s = session(doc.coordinator.sessionId!.split(":").at(-1)!); store.putSession(s);
  await until(() => store.focus.get().coordinator.generation === s.generation);
  store.putSession({ ...s, generation: "replacement" });
  assert.throws(() => store.focus.agentRead({ sessionId: s.id, generation: "replacement" }), status(403));
});

function origin(server: Server) {
  const address = server.address(); assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}
async function until(test: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 160; i++) { if (await test()) return; await delay(25); }
  assert.fail("Timed out waiting for fixture state");
}
test("Focus HTTP and both authenticated native hops coalesce owner edits, exclude self and acknowledge exact sync batches", async t => {
  const home = join(process.cwd(), `.abr-focus-test-${id()}`);
  await mkdir(home, { mode: 0o700 });
  const config = await initialize(home);
  const server = await startServer({ home, port: 0, host: "127.0.0.1", token: config.server.token,
    historyRead: async (s, query) => {
      if (query.operation === "user-messages") {
        return { historyEpoch: "epoch", data: { cursor: 2, highWatermark: 3, hasEarlier: false, hasMore: false, oldestCursor: 1,
          messages: [
            { sequence: 1, id: "hist-u1", sessionId: s.id, generation: "native:epoch", timestamp: s.updatedAt, preview: "Old historical TODO request" },
            { sequence: 2, id: "public-u", sessionId: s.id, generation: "native:epoch", timestamp: s.updatedAt, preview: "Public user excerpt" },
          ] } };
      }
      assert.equal(query.operation, "history");
      assert.equal(query.options.excludeTools, true);
      assert.equal(query.options.excludeSubagents, true);
      return { historyEpoch: "epoch", data: { cursor: 3, highWatermark: 3, hasEarlier: false, hasMore: false, oldestCursor: 1,
        events: [
          { sequence: 1, event: { id: "public-u", sessionId: s.id, generation: "native:epoch", type: "user.message", timestamp: s.updatedAt, data: { content: "Public user excerpt" } } },
          { sequence: 2, event: { id: "private-r", sessionId: s.id, generation: "native:epoch", type: "assistant.message", timestamp: s.updatedAt, data: { phase: "reasoning", content: "SECRET_REASONING" } } },
          { sequence: 3, event: { id: "public-a", sessionId: s.id, generation: "native:epoch", type: "assistant.message", timestamp: s.updatedAt, data: { content: "Public assistant reply" } } },
        ] } };
    } });
  const url = origin(server.server), headers = { authorization: `Bearer ${config.server.token}`, "content-type": "application/json" };
  const daemon = await startDaemon({ home, port: 0, host: "127.0.0.1", machineId: config.machineId,
    token: config.daemon.token, upstream: { url, token: config.server.token } });
  config.daemon.port = Number(new URL(origin(daemon.server)).port);
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const bridges: Awaited<ReturnType<typeof startBridge>>[] = [], sends: string[] = [];
  t.after(async () => {
    for (const bridge of bridges) await bridge.stop();
    await daemon.close(); await server.close(); await rm(home, { force: true, recursive: true });
  });
  async function connect(nativeSessionId: string) {
    const tools = createFocusTools(), sessionId = sessionKey(config.machineId, "extension", nativeSessionId);
    const bridge = await startBridge({ home, focusTools: tools, shutdownGraceMs: 0, log: () => {}, session: {
      sessionId: nativeSessionId, rpc: { metadata: { isProcessing: async () => ({ processing: false }) } },
      on: () => () => {}, send: async () => { sends.push(sessionId); return ""; }, abort: async () => {},
    } });
    bridges.push(bridge);
    await until(() => server.store.getSession(sessionId)?.activity === "idle");
    return { sessionId, generation: bridge.generation, call: (name: string, args: object) =>
      tools.tools.find(t => t.name === `abr_focus_${name}`)!.handler(args, { sessionId: nativeSessionId }) };
  }
  const coordinator = await connect("coordinator"), source = await connect("source");
  const get = async () => focusDocSchema.parse((({ live, ...doc }) => doc)(await (await fetch(url + "/api/focus", { headers })).json()));
  const post = async (endpoint: string, data: unknown, expected = 200): Promise<FocusDoc> => {
    const r = await fetch(url + `/api/focus/${endpoint}`, { method: "POST", headers, body: JSON.stringify(data) });
    const body = await r.json(); assert.equal(r.status, expected, JSON.stringify(body)); return body;
  };
  assert.equal((await fetch(url + "/api/focus")).status, 401);
  assert.equal((await coordinator.call("read", {})).resultType, "failure");
  const bind = { ...request(0), action: "bind", sessionId: coordinator.sessionId, generation: coordinator.generation };
  let doc = await post("coordinator", bind);
  assert.equal((await source.call("read", {})).resultType, "failure");
  const taskId = id();
  doc = await post("operations", batch(doc.revision, { type: "add_task", task: { id: taskId, title: "Project" } }));
  doc = await post("operations", batch(doc.revision, { type: "update_task", taskId, patch: { status: "doing" } }));
  assert.equal(sends.length, 0);
  await post("operations", batch(doc.revision, { type: "add_comment", comment: { id: id(), taskId, body: "@agent advise" } }));
  await until(() => sends.length === 1);
  const read = await coordinator.call("read", {}); assert.equal(read.resultType, "success", read.textResultForLlm);
  const state = JSON.parse(read.textResultForLlm);
  assert.deepEqual(state.sessionDelta.map((s: { sessionId: string }) => s.sessionId), [source.sessionId]);
  assert.deepEqual(state.unlinkedSessions.map((s: { sessionId: string }) => s.sessionId), [source.sessionId]);
  assert.equal(state.coordinator.pendingHumanChanges.length, 3); assert.ok(state.coordinator.syncing);
  await post("sync", request(state.revision), 409);
  assert.equal((await coordinator.call("evidence", { sessionId: coordinator.sessionId })).resultType, "failure");
  const evidence = await coordinator.call("evidence", { sessionId: source.sessionId });
  assert.equal(evidence.resultType, "success");
  assert.match(evidence.textResultForLlm, /Public user excerpt/);
  assert.match(evidence.textResultForLlm, /Public assistant reply/);
  assert.match(evidence.textResultForLlm, /Old historical TODO request/);
  assert.doesNotMatch(evidence.textResultForLlm, /SECRET_REASONING/);
  const reply = await coordinator.call("propose", { ...request(state.revision), completeBatchId: state.coordinator.batch.id,
    comments: [{ id: id(), taskId, body: "@agent coordinator comments do not schedule work" }] });
  assert.equal(reply.resultType, "success", reply.textResultForLlm);
  doc = await get(); assert.equal(doc.coordinator.syncing, false);
  assert.deepEqual(doc.coordinator.pendingHumanChanges, []); assert.deepEqual(Object.keys(doc.coordinator.sessionCursors), [source.sessionId]);
  await delay(2600); assert.deepEqual(sends, [coordinator.sessionId]);
  const sync = request(doc.revision); doc = await post("sync", sync); await until(() => sends.length === 2);
  assert.equal((await post("sync", sync)).revision, doc.revision);
  doc = await post("coordinator", { ...bind, ...request(doc.revision) });
  assert.equal(doc.coordinator.batch?.id, sync.requestId, "binding the identical generation cannot duplicate in-flight work");
  await post("coordinator", { ...request(doc.revision), action: "disable" });
  assert.equal((await coordinator.call("read", {})).resultType, "failure");
  assert.equal((await post("coordinator", bind)).coordinator.enabled, false);
});

test("Focus excludes dead unlisted sessions from delta and offline sessions from unlinkedSessions", () => {
  const active: Session = { ...session("active"), updatedAt: "2026-12-10T02:00:00.000Z" };
  const offlineListed: Session = { ...session("offline-listed"), connected: false, pid: 123, processState: "present", updatedAt: "2026-12-10T01:00:00.000Z" };
  const deadProcess: Session = { ...session("dead-proc"), connected: false, pid: 456, processState: "missing", updatedAt: "2026-12-10T03:00:00.000Z" };
  const deadDir: Session = { ...session("dead-dir"), connected: false, nativeDirectory: "missing", updatedAt: "2026-12-10T04:00:00.000Z" };
  const coord: FocusDoc["coordinator"] = { enabled: true, sessionId: session("coord").id, syncing: false, sessionCursors: {}, pendingHumanChanges: [] };
  const delta = focusDelta([active, offlineListed, deadProcess, deadDir], coord).map(s => s.nativeSessionId);
  assert.deepEqual(delta, ["active", "offline-listed"]);
  assert.deepEqual(focusAutoSessionDelta([active, offlineListed, deadProcess, deadDir], coord).map(s => s.nativeSessionId), ["active"]);
});

test("Focus auto-syncs dynamically on new connected sessions and conversation updates without looping on heartbeats", async t => {
  const store = new BridgeStore(":memory:", { history: false });
  const coordSession = session("coord");
  store.putSession(coordSession);
  const sends: string[] = [];
  const coordinator = new FocusCoordinator(
    store,
    async cmd => {
      sends.push(cmd.id);
      return { commandId: cmd.id, sessionId: cmd.sessionId, generation: cmd.generation, status: "accepted" };
    },
    s => s.connected,
    10,
    { sessionDelay: 25, runningDelay: 120, sessionCooldown: 30 },
  );
  t.after(() => { coordinator.close(); store.close(); });
  const binding = { sessionId: coordSession.id, generation: coordSession.generation };
  await coordinator.configure({ ...request(0), action: "bind", ...binding });
  await delay(60);
  assert.equal(sends.length, 0, "no sync when there are no other sessions");

  // 1. A new connected session triggers an automatic incremental sync without manual sync.
  const worker: Session = { ...session("worker-1"), updatedAt: "2026-12-10T03:00:00.000Z", historyUpdatedAt: "2026-12-10T03:00:00.000Z" };
  store.putSession(worker);
  await until(() => sends.length === 1);
  let doc = store.focus.get();
  assert.ok(doc.coordinator.batch?.cursors[worker.id]);
  const done1 = store.focus.write({ kind: "agent", binding, input: { ...request(doc.revision), completeBatchId: doc.coordinator.batch!.id } }).doc;
  coordinator.observe(done1);

  // 2. Heartbeat updatedAt-only tick does not trigger another sync.
  store.putSession({ ...worker, updatedAt: "2026-12-10T03:00:10.000Z" });
  await delay(90);
  assert.equal(sends.length, 1, "heartbeat without historyUpdatedAt change does not re-trigger auto-sync");

  // 3. New conversation progress (historyUpdatedAt advances) triggers an incremental sync automatically.
  store.putSession({ ...worker, updatedAt: "2026-12-10T03:01:00.000Z", historyUpdatedAt: "2026-12-10T03:01:00.000Z" });
  await until(() => sends.length === 2);
  doc = store.focus.get();
  const done2 = store.focus.write({ kind: "agent", binding, input: { ...request(doc.revision), completeBatchId: doc.coordinator.batch!.id } }).doc;
  coordinator.observe(done2);

  // 4. Disabling autoSync suppresses automatic session-triggered syncs.
  const disabled = store.focus.write({ kind: "owner", input: batch(done2.revision, { type: "update_preferences", patch: { autoSync: false } }) }).doc;
  coordinator.observe(disabled);
  store.putSession({ ...session("worker-2"), updatedAt: "2026-12-10T03:02:00.000Z", historyUpdatedAt: "2026-12-10T03:02:00.000Z" });
  await delay(90);
  assert.equal(sends.length, 2, "autoSync=false suppresses automatic session sync");
});

test("Focus supports planning status and high-level work items updated by both owner and coordinator", async t => {
  const store = new BridgeStore(":memory:", { history: false }); t.after(() => store.close());
  const coord = session("coord"), worker = session("worker");
  store.putSession(coord); store.putSession(worker);
  const binding = { sessionId: coord.id, generation: coord.generation };
  store.focus.write({ kind: "config", input: { ...request(0), action: "bind", ...binding } });

  const taskId = id(), item1 = id(), item2 = id();
  const created = store.focus.write({ kind: "agent", binding, input: {
    ...request(1),
    proposals: [{
      id: id(), kind: "create_task", title: "Extract release work", reason: "From conversation",
      patch: {
        id: taskId, title: "Release 2.0", status: "planning",
        items: [
          { id: item1, title: "Design migration plan", status: "planning", note: "Drafting schema", sessionId: worker.id },
          { id: item2, title: "Run integration suite", status: "todo", note: "" },
        ],
      },
      evidenceRefs: [{ sessionId: worker.id, excerpt: "Drafting migration plan" }],
    }],
  } }).doc;
  assert.equal(created.tasks[0]?.status, "planning");
  assert.equal(created.tasks[0]?.items.length, 2);
  const firstStamp = created.tasks[0]!.items[0]!.updatedAt;

  // Rejects agent work item referencing coordinator itself or unknown session, and duplicate IDs.
  assert.throws(() => store.focus.write({ kind: "agent", binding, input: {
    ...request(created.revision),
    proposals: [{
      id: id(), kind: "update_task", taskId, title: "Bad ref", reason: "Invalid",
      patch: { items: [{ id: item1, title: "Bad", status: "doing", note: "", sessionId: coord.id }] },
      evidenceRefs: [{ sessionId: worker.id }],
    }],
  } }), status(409));
  assert.throws(() => store.focus.write({ kind: "owner", input: batch(created.revision, {
    type: "update_task", taskId, patch: { items: [{ id: item1, title: "Dup A", status: "todo", note: "" }, { id: item1, title: "Dup B", status: "done", note: "" }] },
  }) }), status(400));

  await delay(10);
  // Updating item2 preserves item1's original updatedAt while advancing item2's timestamp.
  const updated = store.focus.write({ kind: "agent", binding, input: {
    ...request(created.revision),
    proposals: [{
      id: id(), kind: "update_task", taskId, title: "Progress update", reason: "Tests running",
      patch: {
        status: "doing",
        items: [
          { id: item1, title: "Design migration plan", status: "planning", note: "Drafting schema", sessionId: worker.id },
          { id: item2, title: "Run integration suite", status: "done", note: "All green", sessionId: worker.id },
        ],
      },
      evidenceRefs: [{ sessionId: worker.id, excerpt: "Integration suite passed" }],
    }],
  } }).doc;
  assert.equal(updated.tasks[0]?.status, "doing");
  assert.equal(updated.tasks[0]?.items[0]?.updatedAt, firstStamp);
  assert.equal(updated.tasks[0]?.items[1]?.status, "done");
  assert.notEqual(updated.tasks[0]?.items[1]?.updatedAt, firstStamp);
});

test("Focus prunes resolved proposal history before enforcing the document byte limit", async t => {
  const store = new BridgeStore(":memory:", { history: false }); t.after(() => store.close());
  const coord = session("coord"), worker = session("worker");
  store.putSession(coord); store.putSession(worker);
  const binding = { sessionId: coord.id, generation: coord.generation };
  store.focus.write({ kind: "config", input: { ...request(0), action: "bind", ...binding } });
  const taskId = id();
  let doc = store.focus.write({ kind: "owner", input: batch(1, { type: "add_task", task: { id: taskId, title: "Long running" } }) }).doc;
  const pendingId = id();
  doc = store.focus.write({ kind: "agent", binding, input: {
    ...request(doc.revision),
    proposals: [{
      id: pendingId, kind: "decision", taskId, title: "Pending choice", reason: "Must never be pruned",
      patch: { options: ["Keep", "Drop"] }, evidenceRefs: [{ sessionId: worker.id }],
    }],
  } }).doc;
  for (let i = 0; i < 80; i++) {
    doc = store.focus.write({ kind: "agent", binding, input: {
      ...request(doc.revision),
      proposals: [{
        id: id(), kind: "update_task", taskId, title: `Auto update ${i}`, reason: "x".repeat(400),
        patch: { progressNote: `Step ${i} ` + "y".repeat(400) }, evidenceRefs: [{ sessionId: worker.id }],
      }],
    } }).doc;
  }
  assert.ok(doc.proposals.some(p => p.id === pendingId && p.state === "pending"));
  assert.ok(doc.proposals.filter(p => p.state !== "pending").length <= 64);
  const saved = store.focus.write({ kind: "owner", input: batch(doc.revision, {
    type: "update_task", taskId, patch: { status: "done" },
  }) }).doc;
  assert.equal(saved.tasks[0]?.status, "done");
});
