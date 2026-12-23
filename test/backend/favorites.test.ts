import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../dist/server.js";
import { favoritesSchema, type FavoriteTarget } from "../../dist/protocol/favorites.js";
import type { Session } from "../../dist/protocol.js";
import { RuntimeStore } from "../../dist/storage/runtime-store.js";
import { PersistenceError } from "../../dist/storage/store-persistence.js";
import { BridgeStore } from "../../dist/storage/store.js";

const target = (machineId = randomUUID()): Session => ({
  id: `${machineId}:extension:fixture`, nativeSessionId: "fixture", machineId, adapter: "extension",
  generation: "one", title: "Native title", cwd: "/workspace/project", connected: false, activity: "idle",
  capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, updatedAt: new Date().toISOString(),
});
test("project lookups follow exact machine and path identities without cloning inventory snapshots", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-project-lookup-"));
  const stores = [await RuntimeStore.open(join(home, "store.sqlite")), new BridgeStore(":memory:", { history: false })];
  t.after(async () => {
    for (const store of stores) {
      if (store instanceof RuntimeStore) await store.closeAsync();
      else store.close();
    }
    await rm(home, { recursive: true, force: true });
  });
  for (const store of stores) {
    const session = target();
    store.putSession(session);
    const listing = t.mock.method(store, "sessions", () => assert.fail("Project lookups must not clone inventory snapshots"));
    assert.equal(store.hasProject(session.machineId, session.cwd + "/"), true);
    assert.equal(store.hasProject(randomUUID(), session.cwd), false);
    assert.equal(store.hasProject(session.machineId, session.cwd + "-other"), false);
    store.putSession({ ...session, adapter: "process", id: session.id.replace(":extension:", ":process:"), cwd: "/legacy" });
    assert.equal(store.hasProject(session.machineId, "/legacy"), false);
    for (const [cwd, query, expected] of [
      ["/", "/", true], ["///", "/", false], ["\\", "/", false], ["C:\\project\\\\", "C:\\project", true],
    ] as const) {
      const observed = { ...target(), cwd };
      store.putSession(observed);
      assert.equal(store.hasProject(observed.machineId, query), expected);
    }
    store.putSession({ ...session, cwd: "/moved" });
    assert.equal(store.hasProject(session.machineId, session.cwd), false);
    assert.equal(store.hasProject(session.machineId, "/moved"), true);
    listing.mock.restore();
  }
});

test("favorites persist independently of annotations and idempotent project identities stay machine-scoped", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-favorites-")), token = "f".repeat(64);
  let service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  t.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const first = target(), second = target();
  service.store.putSession(first); service.store.putSession(second);
  const address = service.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  async function star(target: FavoriteTarget, starred = true) {
    const response = await fetch(`${base}/api/favorites`, { method: "PUT", headers, body: JSON.stringify({ target, starred }) });
    assert.equal(response.status, 200);
    return favoritesSchema.parse((await response.json() as { favorites: unknown }).favorites);
  }
  const a = { kind: "session" as const, sessionId: first.id };
  const listSessions = t.mock.method(service.store, "sessions", () => assert.fail("Favorite targets must not enumerate the inventory"));
  assert.equal((await star(a)).revision, 1);
  assert.equal((await star(a)).revision, 1);
  const p = { kind: "project" as const, machineId: first.machineId, cwd: first.cwd };
  assert.equal((await star({ ...p, cwd: p.cwd + "/" })).revision, 2);
  assert.equal((await star(p)).revision, 2);
  assert.equal((await star({ ...p, machineId: second.machineId })).items.length, 3);
  assert.equal((await star(a, false)).revision, 4);
  listSessions.mock.restore();
  assert.equal(service.store.getSession(first.id)?.title, first.title);
  assert.deepEqual(service.store.annotations(), {});
  const saved = service.store.favorites();
  await service.close();
  service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  assert.deepEqual(service.store.favorites(), saved);
});

test("message pins persist positions only and merge individual changes across server restarts", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-pins-")), token = "p".repeat(64);
  let service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  t.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const session = target();
  service.store.putSession(session);
  const address = service.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const first = { eventId: "first", sequence: 1 }, second = { eventId: "second", sequence: 2 };
  const change = (input: object) => fetch(`${base}/api/message-pins`, { method: "PUT", headers,
    body: JSON.stringify({ sessionId: session.id, pinned: true, ...input }) });
  assert.equal((await change({ ...first, text: "not metadata" })).status, 400);
  assert.equal((await change({ ...first, sessionId: "missing" })).status, 404);
  assert.equal((await change(first)).status, 200);
  assert.equal((await change(first)).status, 200);
  assert.equal((await change(second)).status, 200);
  assert.deepEqual(service.store.messagePins(), [{ sessionId: session.id, revision: 2, items: [second, first] }]);
  assert.equal((await change({ ...second, pinned: false })).status, 200);
  await service.close();
  service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  assert.deepEqual(service.store.messagePins(), [{ sessionId: session.id, revision: 3, items: [first] }]);
});

test("favorite mutations require authentication, same-origin cookies and a recorded extension target", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-favorite-auth-")), token = "f".repeat(64);
  const service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  t.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const session = target(); service.store.putSession(session);
  const address = service.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, body = JSON.stringify({ target: { kind: "session", sessionId: session.id }, starred: true });
  t.mock.method(service.store, "sessions", () => assert.fail("Session target validation must not enumerate the inventory"));
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", body, headers: { origin: base } })).status, 401);
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: base } });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", body, headers: { cookie, origin: "https://other.invalid" } })).status, 403);
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", body, headers: { cookie, origin: base } })).status, 200);
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", headers: { cookie, origin: base },
    body: JSON.stringify({ target: { kind: "session", sessionId: "missing" }, starred: true }) })).status, 404);
  const legacy = { ...session, adapter: "process" as const, id: session.id.replace(":extension:", ":process:") };
  service.store.putSession(legacy);
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", headers: { cookie, origin: base },
    body: JSON.stringify({ target: { kind: "session", sessionId: legacy.id }, starred: true }) })).status, 404);
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", headers: { cookie, origin: base },
    body: JSON.stringify({ target: { kind: "session", sessionId: "missing" }, starred: false }) })).status, 200);
});

test("a favorite queued behind stalled storage neither reports success nor appears after timeout", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-favorite-stall-")), gate = new Int32Array(new SharedArrayBuffer(4));
  const store = await RuntimeStore.open(join(home, "store.sqlite"), { timeoutMs: 500, writeGate: gate.buffer });
  t.after(async () => { Atomics.store(gate, 0, 0); Atomics.notify(gate, 0); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const session = target(); store.putSession(session); await store.flush();
  Atomics.store(gate, 0, 1); store.putSession({ ...session, title: "Pending" });
  await assert.rejects(store.setFavorite({ kind: "session", sessionId: session.id }, true), PersistenceError);
  assert.deepEqual(store.favorites(), { revision: 0, items: [] });
  Atomics.store(gate, 0, 0); Atomics.notify(gate, 0); await store.flush();
  assert.deepEqual(store.favorites(), { revision: 0, items: [] });
});
