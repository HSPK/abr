import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../dist/server.js";
import { inventoryAliasKey, type InventoryAlias, type InventoryAliasTarget } from "../../dist/protocol/inventory-aliases.js";
import type { Session } from "../../dist/protocol.js";
import { RuntimeStore } from "../../dist/storage/runtime-store.js";
import { PersistenceError } from "../../dist/storage/store-persistence.js";

const makeSession = (machineId = randomUUID()): Session => ({
  id: `${machineId}:extension:fixture`, nativeSessionId: "fixture", machineId, adapter: "extension",
  generation: "one", title: "Native title", cwd: "/workspace/project", connected: false, activity: "idle",
  capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, updatedAt: new Date().toISOString(),
});

test("inventory aliases persist by exact target with conflict checks and revision-preserving resets", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-aliases-")), token = "a".repeat(64);
  let service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  t.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const first = makeSession(), second = makeSession(), emptyMachine = randomUUID();
  service.store.putSession(first); service.store.putSession(second);
  service.store.registerMachine(emptyMachine, "empty-native-host");
  const address = service.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  async function save(target: InventoryAliasTarget, name: string, revision = 0, status = 200) {
    const response = await fetch(`${base}/api/inventory-aliases`, { method: "PUT", headers, body: JSON.stringify({ target, name, revision }) });
    assert.equal(response.status, status);
    return response.json() as Promise<{ alias: InventoryAlias }>;
  }
  const project = { kind: "project" as const, machineId: first.machineId, cwd: first.cwd };
  const machine = { kind: "machine" as const, machineId: first.machineId };
  const notifications: InventoryAlias[][] = [];
  service.store.onChange(change => { if (change.type === "sessions") notifications.push(service.store.aliases()); });
  const listSessions = t.mock.method(service.store, "sessions", () => assert.fail("Alias targets must not enumerate the inventory"));
  const saved = await save({ ...project, cwd: project.cwd + "/" }, "  Build <box>  ");
  assert.deepEqual(saved.alias, { target: project, name: "Build <box>", revision: 1 });
  assert.ok(notifications.some(items => items.some(item => item.name === "Build <box>")), "alias is cached before notifying");
  await save(project, "Stale edit", 0, 409);
  await save({ ...project, machineId: second.machineId }, "Review");
  const listMachines = t.mock.method(service.store, "machines", () => assert.fail("Machine aliases must not enumerate the inventory"));
  await save(machine, "Desk");
  await save({ kind: "machine", machineId: emptyMachine }, "Empty machine");
  listMachines.mock.restore();
  assert.equal(service.store.aliases().length, 4);
  assert.equal((await save(project, "", 1)).alias.revision, 2);
  await save(project, "Stale creation after reset", 0, 409);
  listSessions.mock.restore();
  const inventory = await (await fetch(`${base}/api/sessions`, { headers })).json() as { sessions: Session[]; aliases: InventoryAlias[] };
  assert.equal(inventory.sessions.find(item => item.id === first.id)?.cwd, first.cwd);
  assert.equal(inventory.sessions.find(item => item.id === first.id)?.title, first.title);
  assert.equal(service.store.machines().find(item => item.id === emptyMachine)?.hostname, "empty-native-host");
  assert.deepEqual(service.store.annotations(), {});
  const before = new Map(inventory.aliases.map(alias => [inventoryAliasKey(alias.target), alias]));
  await service.close();
  service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  assert.deepEqual(new Map(service.store.aliases().map(alias => [inventoryAliasKey(alias.target), alias])), before);
});

test("alias edits require authenticated same-origin access, valid names and recorded targets", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-alias-auth-")), token = "a".repeat(64);
  const service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  t.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const session = makeSession(); service.store.putSession(session);
  const address = service.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, url = `${base}/api/inventory-aliases`;
  const value = { target: { kind: "project", machineId: session.machineId, cwd: session.cwd }, name: "Build", revision: 0 };
  const body = JSON.stringify(value);
  assert.equal((await fetch(url, { method: "PUT", body, headers: { origin: base } })).status, 401);
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: base } });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!, headers = { cookie, origin: base };
  assert.equal((await fetch(url, { method: "PUT", body, headers: { cookie, origin: "https://other.invalid" } })).status, 403);
  for (const name of ["x".repeat(129), "two\nlines", "control\u0000character"]) {
    assert.equal((await fetch(url, { method: "PUT", headers, body: JSON.stringify({ ...value, name }) })).status, 400);
  }
  assert.equal((await fetch(url, { method: "PUT", headers, body: JSON.stringify({ ...value, target: { ...value.target, cwd: "/missing" } }) })).status, 404);
  assert.equal((await fetch(url, { method: "PUT", headers, body: JSON.stringify({ ...value, target: { kind: "machine", machineId: randomUUID() } }) })).status, 404);
  assert.equal((await fetch(url, { method: "PUT", body, headers })).status, 200);
});

test("an alias queued behind stalled storage neither reports success nor applies after expiry", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-alias-stall-")), gate = new Int32Array(new SharedArrayBuffer(4));
  const store = await RuntimeStore.open(join(home, "store.sqlite"), { timeoutMs: 100, writeGate: gate.buffer });
  t.after(async () => { Atomics.store(gate, 0, 0); Atomics.notify(gate, 0); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const session = makeSession(); store.putSession(session); await store.flush();
  Atomics.store(gate, 0, 1); store.putSession({ ...session, title: "Pending" });
  await assert.rejects(store.setAlias({ target: { kind: "machine", machineId: session.machineId }, name: "Desk", revision: 0 }), PersistenceError);
  assert.deepEqual(store.aliases(), []);
  Atomics.store(gate, 0, 0); Atomics.notify(gate, 0); await store.flush();
  assert.deepEqual(store.aliases(), []);
});
