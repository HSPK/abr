import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../server.js";
import { favoritesSchema, type FavoriteTarget } from "../favorites.js";
import type { Session } from "../protocol.js";
import { RuntimeStore } from "../runtime-store.js";
import { PersistenceError } from "../store-persistence.js";

const target = (machineId = randomUUID()): Session => ({
  id: `${machineId}:extension:fixture`, nativeSessionId: "fixture", machineId, adapter: "extension",
  generation: "one", title: "Native title", cwd: "/workspace/project", connected: false, activity: "idle",
  capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, updatedAt: new Date().toISOString(),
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
  assert.equal((await star(a)).revision, 1);
  assert.equal((await star(a)).revision, 1);
  const p = { kind: "project" as const, machineId: first.machineId, cwd: first.cwd };
  assert.equal((await star({ ...p, cwd: p.cwd + "/" })).revision, 2);
  assert.equal((await star(p)).revision, 2);
  assert.equal((await star({ ...p, machineId: second.machineId })).items.length, 3);
  assert.equal((await star(a, false)).revision, 4);
  assert.equal(service.store.getSession(first.id)?.title, first.title);
  assert.deepEqual(service.store.annotations(), {});
  const saved = service.store.favorites();
  await service.close();
  service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  assert.deepEqual(service.store.favorites(), saved);
});

test("favorite mutations require authentication, same-origin cookies and a recorded extension target", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-favorite-auth-")), token = "f".repeat(64);
  const service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  t.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const session = target(); service.store.putSession(session);
  const address = service.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, body = JSON.stringify({ target: { kind: "session", sessionId: session.id }, starred: true });
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", body, headers: { origin: base } })).status, 401);
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: base } });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", body, headers: { cookie, origin: "https://other.invalid" } })).status, 403);
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", body, headers: { cookie, origin: base } })).status, 200);
  assert.equal((await fetch(`${base}/api/favorites`, { method: "PUT", headers: { cookie, origin: base },
    body: JSON.stringify({ target: { kind: "session", sessionId: "missing" }, starred: true }) })).status, 404);
});

test("a favorite queued behind stalled storage neither reports success nor appears after timeout", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-favorite-stall-")), gate = new Int32Array(new SharedArrayBuffer(4));
  const store = await RuntimeStore.open(join(home, "store.sqlite"), { timeoutMs: 100, writeGate: gate.buffer });
  t.after(async () => { Atomics.store(gate, 0, 0); Atomics.notify(gate, 0); await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const session = target(); store.putSession(session); await store.flush();
  Atomics.store(gate, 0, 1); store.putSession({ ...session, title: "Pending" });
  await assert.rejects(store.setFavorite({ kind: "session", sessionId: session.id }, true), PersistenceError);
  assert.deepEqual(store.favorites(), { revision: 0, items: [] });
  Atomics.store(gate, 0, 0); Atomics.notify(gate, 0); await store.flush();
  assert.deepEqual(store.favorites(), { revision: 0, items: [] });
});
