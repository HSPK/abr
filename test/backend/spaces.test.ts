import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RuntimeStore } from "../../dist/storage/runtime-store.js";
import { BridgeStore } from "../../dist/storage/store.js";
import { createHttpService } from "../../dist/http/http.js";
import { closeServer, listen } from "../../dist/shared/service.js";
import { spaceDocSchema, type SpaceNode, type SpaceOp } from "../../dist/protocol/space-protocol.js";
import type { Session } from "../../dist/protocol.js";

const id = randomUUID;
const node = (extra: Partial<SpaceNode> = {}): SpaceNode => ({
  id: id(), kind: "note", x: 0, y: 0, width: 240, height: 160, title: "", body: "", ...extra,
});
const batch = (baseRevision: number, ...operations: SpaceOp[]) => ({ requestId: id(), baseRevision, operations });
const session = (): Session => {
  const machineId = id();
  return { id: `${machineId}:extension:fixture`, nativeSessionId: "fixture", machineId, generation: "one",
    adapter: "extension", connected: true, cwd: "/", title: "Test", activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, terminal: false, interrupt: true, spaceTools: true } };
};
const hasStatus = (status: number) => (error: unknown) => error instanceof Error && "status" in error && error.status === status;

test("Space batches commit atomically, receipts survive restart, and stale operations never reapply", async t => {
  const directory = join(process.cwd(), `.abr-space-test-${id()}`), path = join(directory, "server.sqlite");
  await mkdir(directory, { mode: 0o700 });
  let runtime = await RuntimeStore.open(path);
  t.after(async () => { await runtime.closeAsync(); await rm(directory, { recursive: true, force: true }); });
  let notices = 0;
  runtime.onChange(change => { if (change.type === "spaces") notices++; });
  const create = { title: "Research", requestId: id() };
  const doc = await runtime.space.create(create);
  assert.equal((await runtime.space.create(create)).id, doc.id);
  assert.equal(notices, 1);
  await assert.rejects(runtime.space.create({ ...create, title: "other" }), hasStatus(409));
  const parent = node({ kind: "frame" }), child = node({ kind: "frame", frameId: parent.id, body: "evidence-not-in-receipts" });
  const link = { id: id(), from: parent.id, to: child.id, label: "related" };
  const add = batch(0, { type: "link", link }, { type: "add", node: child }, { type: "add", node: parent });
  const first = await runtime.space.operations(doc.id, add);
  spaceDocSchema.parse(first);
  assert.equal(first.changes[0]?.actor, "human");
  assert.deepEqual((await runtime.space.list()).spaces, [{ id: doc.id, title: "Research", revision: 1 }]);
  await assert.rejects(runtime.space.operations(doc.id, batch(1, { type: "update", id: child.id, patch: { title: "must roll back" } },
    { type: "update", id: parent.id, patch: { frameId: child.id } })), hasStatus(400));
  await assert.rejects(runtime.space.operations(doc.id, batch(1, { type: "link", link: { ...link, id: id(), to: id() } })), hasStatus(400));
  await assert.rejects(runtime.space.operations(doc.id, { ...add, requestId: id() }), hasStatus(409));
  await assert.rejects(runtime.space.operations(doc.id, { ...add, baseRevision: 1 }), hasStatus(409));
  assert.deepEqual(await runtime.space.get(doc.id), first);
  assert.equal(notices, 2);
  const second = await runtime.space.operations(doc.id, batch(1, { type: "remove", id: parent.id }));
  assert.deepEqual(second.links, []); assert.equal(second.nodes[0]?.frameId, undefined);
  assert.equal(notices, 3);
  await runtime.closeAsync();
  const db = new DatabaseSync(path, { readOnly: true });
  try { assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM space_receipts").all()), /evidence-not-in-receipts/); }
  finally { db.close(); }
  runtime = await RuntimeStore.open(path);
  assert.deepEqual(await runtime.space.operations(doc.id, add), second);
  assert.deepEqual(await runtime.space.get(doc.id), second);
});

test("Space size is bounded by UTF-8 bytes, not just node and character counts", t => {
  const runtime = new BridgeStore(":memory:", { history: false });
  t.after(() => runtime.close());
  const { space } = runtime, doc = space.create({ title: "Budget" });
  const operations = Array.from({ length: 22 }, (): SpaceOp => ({ type: "add", node: node({ body: "汉".repeat(16_384) }) }));
  assert.throws(() => space.operations(doc.id, batch(0, ...operations)), hasStatus(429));
  assert.deepEqual(space.get(doc.id), doc);
  assert.equal(space.operations(doc.id, batch(0, ...operations.slice(0, 20))).nodes.length, 20);
});

test("handoffs bind scope to exact nodes and generation without silent reauthorization on UUID reuse", async t => {
  const runtime = await RuntimeStore.open(":memory:");
  t.after(() => runtime.closeAsync());
  const target = session(), other = session();
  for (const value of [target, other]) { runtime.registerMachine(value.machineId); runtime.putSession(value); }
  const { id: spaceId } = await runtime.space.create({ title: "Project" });
  const hidden = node({ kind: "frame", title: "private frame" }), selected = node({ frameId: hidden.id });
  const humanEdge = { id: id(), from: selected.id, to: hidden.id, label: "private link" };
  await runtime.space.operations(spaceId, batch(0, { type: "add", node: hidden }, { type: "add", node: selected }, { type: "link", link: humanEdge }));
  const grant = { sessionId: target.id, generation: target.generation, nodeIds: [selected.id], requestId: id(), baseRevision: 1 };
  const binding = { handoffId: grant.requestId, sessionId: grant.sessionId, generation: grant.generation };
  const create = await runtime.space.grant(spaceId, grant);
  assert.deepEqual(create, { handoffId: grant.requestId });
  assert.deepEqual(await runtime.space.grant(spaceId, grant), create);
  await assert.rejects(runtime.space.grant(spaceId, { ...grant, requestId: id(), baseRevision: 0 }), hasStatus(409));
  await assert.rejects(runtime.space.grant(spaceId, { ...grant, nodeIds: [hidden.id] }), hasStatus(409));
  await assert.rejects(runtime.spaceAgentRead({ ...binding, sessionId: other.id }), hasStatus(403));
  const view = await runtime.spaceAgentRead(binding);
  assert.equal("title" in view, false);
  assert.deepEqual(view.nodes.map(n => [n.id, n.frameId]), [[selected.id, undefined]]);
  assert.deepEqual(view.links, []); assert.deepEqual(view.changes, []);
  const owned = node(), agentEdge = { id: id(), from: owned.id, to: selected.id, label: "evidence" };
  const submit = batch(1, { type: "add", node: owned }, { type: "link", link: agentEdge }, { type: "update", id: selected.id, patch: { body: "findings" } });
  const reply = await runtime.spaceAgentOperations(binding, submit);
  assert.equal("title" in reply, false);
  assert.deepEqual(reply.nodes.map(n => n.id), [selected.id, owned.id]);
  assert.doesNotMatch(JSON.stringify(reply), /private frame|private link/);
  assert.equal(reply.changes.at(-1)?.actor, `agent:${target.id}@${target.generation}`);
  assert.deepEqual(await runtime.spaceAgentOperations(binding, submit), reply);
  await assert.rejects(runtime.space.operations(spaceId, submit), hasStatus(409));
  for (const op of [
    { type: "update", id: selected.id, patch: { x: 30 } }, { type: "remove", id: selected.id },
    { type: "update", id: hidden.id, patch: { body: "overwrite" } }, { type: "unlink", id: humanEdge.id },
    { type: "add", node: node({ frameId: hidden.id }) },
    { type: "link", link: { ...agentEdge, id: id(), to: hidden.id } },
  ] satisfies SpaceOp[]) await assert.rejects(runtime.spaceAgentOperations(binding, batch(2, op)), hasStatus(403));
  const protectedLink = { ...agentEdge, id: id(), to: hidden.id };
  await runtime.space.operations(spaceId, batch(2, { type: "link", link: protectedLink }));
  await assert.rejects(runtime.spaceAgentOperations(binding, batch(3, { type: "remove", id: owned.id })), hasStatus(403));
  await runtime.space.operations(spaceId, batch(3, { type: "remove", id: selected.id }, { type: "add", node: { ...selected, body: "replacement" } },
    { type: "remove", id: owned.id }, { type: "add", node: { ...owned, body: "replacement" } }));
  assert.deepEqual((await runtime.spaceAgentRead(binding)).nodes, []);
  runtime.putSession({ ...target, generation: "next" });
  await assert.rejects(runtime.spaceAgentRead(binding), hasStatus(409));
  await assert.rejects(runtime.spaceAgentRead({ ...binding, generation: "next" }), hasStatus(403));
  runtime.putSession(target);
  await runtime.space.revoke(spaceId, binding.handoffId);
  await assert.rejects(runtime.spaceAgentRead(binding), hasStatus(403));
  await assert.rejects(runtime.space.grant(spaceId, grant), hasStatus(403));
});

test("only a human can resolve an open decision; expired grants and their retries are inert", t => {
  const runtime = new BridgeStore(":memory:", { history: false });
  t.after(() => runtime.close());
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const target = session(); runtime.putSession(target);
  const { space } = runtime, doc = space.create({ title: "Design" });
  const work = node({ kind: "work", status: "decision" }), owned = node({ kind: "work", status: "decision" });
  space.operations(doc.id, batch(0, { type: "add", node: work }));
  const grant = { sessionId: target.id, generation: target.generation, nodeIds: [work.id], requestId: id() };
  const { handoffId } = space.grant(doc.id, grant), binding = { handoffId, sessionId: target.id, generation: target.generation };
  space.agentOperations(binding, batch(1, { type: "add", node: owned }, { type: "update", id: work.id, patch: { body: "evidence" } }));
  for (const value of [work, owned]) for (const op of [
    { type: "update", id: value.id, patch: { status: "done" } }, { type: "update", id: value.id, patch: { status: null } },
    { type: "remove", id: value.id },
  ] satisfies SpaceOp[]) assert.throws(() => space.agentOperations(binding, batch(2, op)), hasStatus(403));
  space.operations(doc.id, batch(2, { type: "update", id: work.id, patch: { status: "done" } }));
  t.mock.timers.tick(60 * 60 * 1000);
  assert.throws(() => space.agentRead(binding), hasStatus(403));
  assert.throws(() => space.grant(doc.id, grant), hasStatus(403));
});

test("agents can offer bounded choices but only a human can record, clear or remove the answer", t => {
  const runtime = new BridgeStore(":memory:", { history: false });
  t.after(() => runtime.close());
  const target = session(); runtime.putSession(target);
  const { space } = runtime, doc = space.create({ title: "Decision" });
  const selected = node({ kind: "work" }), owned = node({ kind: "work", status: "decision", decisionOptions: ["A", "B"] });
  space.operations(doc.id, batch(0, { type: "add", node: selected }));
  const { handoffId } = space.grant(doc.id, { sessionId: target.id, generation: target.generation, nodeIds: [selected.id], requestId: id() });
  const binding = { handoffId, sessionId: target.id, generation: target.generation };
  space.agentOperations(binding, batch(1, { type: "update", id: selected.id, patch: { status: "decision", decisionOptions: ["X", "Y"] } },
    { type: "add", node: owned }));
  assert.throws(() => space.agentOperations(binding, batch(2, { type: "add", node: { ...owned, id: id(), decisionAnswer: "B" } })), hasStatus(403));
  assert.throws(() => space.operations(doc.id, batch(2, { type: "update", id: selected.id, patch: { decisionAnswer: "Z" } })), hasStatus(400));
  for (const decisionOptions of [["only"], ["X", " X "], ["X", " "], Array.from({ length: 9 }, (_, i) => String(i))]) {
    assert.throws(() => space.operations(doc.id, batch(2, { type: "update", id: selected.id, patch: { decisionOptions } })), hasStatus(400));
  }
  assert.throws(() => space.operations(doc.id, batch(2, { type: "add", node: node({ decisionOptions: ["X", "Y"] }) })), hasStatus(400));
  const answered = space.operations(doc.id, batch(2, { type: "update", id: selected.id, patch: { status: "doing", decisionAnswer: "X" } },
    { type: "update", id: owned.id, patch: { status: "done", decisionAnswer: "A" } }));
  assert.equal(answered.nodes[0]?.decisionAnswer, "X");
  assert.deepEqual(space.agentRead(binding).nodes, answered.nodes);
  for (const value of [owned, selected]) for (const decisionAnswer of [null, "B"]) {
    assert.throws(() => space.agentOperations(binding, batch(3, { type: "update", id: value.id, patch: { decisionAnswer } })), hasStatus(403));
  }
  assert.throws(() => space.agentOperations(binding, batch(3, { type: "remove", id: owned.id })), hasStatus(403));
  for (const value of [owned, selected]) for (const patch of [
    { title: "Revised question" }, { body: "New context" }, { next: "A different action" }, { status: "decision" as const },
    { decisionOptions: [value.id === owned.id ? "A" : "X", "A different choice"] },
  ]) {
    assert.throws(() => space.agentOperations(binding, batch(3, { type: "update", id: value.id, patch })), hasStatus(403));
  }
  assert.deepEqual(space.get(doc.id), answered);
  const followup = node({ kind: "work", status: "decision", title: "Follow-up" });
  space.agentOperations(binding, batch(3, { type: "update", id: selected.id, patch: { status: "done" } },
    { type: "add", node: followup }, { type: "link", link: { id: id(), from: selected.id, to: followup.id, label: "follow-up" } }));
  const cleared = space.operations(doc.id, batch(4, { type: "update", id: selected.id, patch: { decisionAnswer: null, decisionOptions: null } }));
  assert.equal(cleared.nodes[0]?.decisionAnswer, undefined); assert.equal(cleared.nodes[0]?.decisionOptions, undefined);
});

test("an in-flight grant mutation is fenced at commit on disconnect and on deadline", async t => {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const store = await RuntimeStore.open(":memory:", { timeoutMs: 500, writeGate: gate.buffer });
  const release = () => { Atomics.store(gate, 0, 0); Atomics.notify(gate, 0); };
  t.after(async () => { release(); await store.closeAsync(); });
  const target = session(), selected = node();
  store.registerMachine(target.machineId); store.putSession(target);
  const doc = await store.space.create({ title: "Fences" });
  await store.space.operations(doc.id, batch(0, { type: "add", node: selected }));
  const grant = { sessionId: target.id, generation: target.generation, nodeIds: [selected.id], requestId: id() };
  const binding = { ...await store.space.grant(doc.id, grant), sessionId: target.id, generation: target.generation };
  Atomics.store(gate, 0, 1);
  const edit = store.spaceAgentOperations(binding, batch(1, { type: "update", id: selected.id, patch: { body: "not committed" } }));
  await new Promise(resolve => setImmediate(resolve));
  store.putSession({ ...target, connected: false }); release();
  await assert.rejects(edit, hasStatus(409));
  await store.flush();
  Atomics.store(gate, 0, 1);
  await assert.rejects(store.space.operations(doc.id, batch(1, { type: "remove", id: selected.id })), hasStatus(503));
  release();
  assert.equal((await store.space.get(doc.id)).revision, 1);
});

test("Space HTTP requires owner auth and same-origin mutations; a handoff ID is not a bearer credential", async t => {
  const runtime = await RuntimeStore.open(":memory:"), token = "s".repeat(64), target = session();
  runtime.registerMachine(target.machineId); runtime.putSession(target);
  let live = false;
  const server = createHttpService({ name: "test", token, store: runtime, web: true,
    submit: () => assert.fail("Space CRUD must not send prompts"), spaceAgentAvailable: () => live });
  await listen(server, "127.0.0.1", 0);
  t.after(async () => { await closeServer(server); await runtime.closeAsync(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`, owner = { authorization: `Bearer ${token}` };
  const post = (path: string, value: unknown, headers: Record<string, string>) =>
    fetch(`${base}/api/${path}`, { method: "POST", headers, body: JSON.stringify(value) });
  assert.equal((await fetch(`${base}/api/spaces`)).status, 401);
  const login = await post("auth/login", {}, { ...owner, origin: base }), cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal((await post("spaces", { title: "denied" }, { cookie, origin: "https://other.invalid" })).status, 403);
  const response = await post("spaces", { title: "Created" }, { cookie, origin: base });
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  const doc = spaceDocSchema.parse(await response.json()), path = `spaces/${doc.id}`, pin = node();
  assert.equal((await post(`${path}/operations`, { ...batch(0, { type: "add", node: pin }), actor: "agent:spoof" }, owner)).status, 400);
  assert.equal((await post(`${path}/operations`, batch(0, { type: "add", node: pin }), owner)).status, 200);
  const grant = { sessionId: target.id, generation: target.generation, nodeIds: [pin.id], requestId: id() };
  assert.equal((await post(`${path}/grants`, grant, owner)).status, 409);
  live = true;
  const issued = await post(`${path}/grants`, grant, { cookie, origin: base });
  assert.equal(issued.status, 200); assert.deepEqual(await issued.json(), { handoffId: grant.requestId });
  assert.equal((await fetch(`${base}/api/${path}`, { headers: { authorization: `Bearer ${grant.requestId}` } })).status, 401);
  assert.equal((await post("space-agent/read", { handoffId: grant.requestId }, { origin: base })).status, 401);
  assert.equal((await post(`${path}/operations`, batch(1, { type: "update", id: pin.id, patch: { url: "javascript:alert(1)" } }), owner)).status, 400);
  assert.equal((await fetch(`${base}/api/${path}/grants/${grant.requestId}`, { method: "DELETE", headers: owner })).status, 200);
  await assert.rejects(runtime.spaceAgentRead({ handoffId: grant.requestId, sessionId: target.id, generation: target.generation }), hasStatus(403));
});
