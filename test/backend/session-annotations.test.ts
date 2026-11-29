import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { startServer } from "../../dist/server.js";
import { sessionAnnotationsSchema, type Session, type SessionAnnotations } from "../../dist/protocol.js";

test("extension-only inventory and persistent annotations keep native metadata independent", async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-annotations-"));
  const token = "e".repeat(64);
  let service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const origin = () => {
    const address = service.server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}`;
  };
  const session: Session = { id: "machine:extension:one", machineId: "machine", nativeSessionId: "one", generation: "g1",
    adapter: "extension", title: "Native title", cwd: "/project", connected: true, activity: "idle",
    updatedAt: new Date().toISOString(), capabilities: { read: true, prompt: true, interrupt: true, terminal: false } };
  service.store.putSession(session);
  for (const adapter of ["tmux", "herdr", "process"] as const) service.store.putSession({ ...session, id: `machine:${adapter}:old`, adapter });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const inventory = async () => {
    const response = await fetch(`${origin()}/api/sessions`, { headers });
    assert.equal(response.status, 200);
    return await response.json() as { sessions: Session[]; annotations: Record<string, SessionAnnotations> };
  };
  assert.deepEqual((await inventory()).sessions.map(item => item.id), [session.id]);
  const endpoint = () => `${origin()}/api/sessions/${encodeURIComponent(session.id)}/annotations`;
  const value = { name: "My project", tags: ["work", "review"], revision: 0 };
  assert.equal((await fetch(endpoint(), { method: "PUT", headers: { "content-type": "application/json", origin: origin() }, body: JSON.stringify(value) })).status, 401);
  assert.equal((await fetch(endpoint(), { method: "PUT", headers: { ...headers, origin: "https://foreign.example" }, body: JSON.stringify(value) })).status, 403);
  const saved = await fetch(endpoint(), { method: "PUT", headers, body: JSON.stringify(value) });
  assert.equal(saved.status, 200);
  const reply = await saved.json() as { annotations: unknown };
  assert.deepEqual(sessionAnnotationsSchema.parse(reply.annotations), { ...value, revision: 1 });
  assert.equal((await fetch(endpoint(), { method: "PUT", headers, body: JSON.stringify({ ...value, name: "Stale overwrite" }) })).status, 409);
  for (const invalid of [{ ...value, revision: 1, tags: ["x", "X"] }, { ...value, revision: 1, tags: ["a,b"] },
    { ...value, revision: 1, name: "x".repeat(129) }, { ...value, revision: 1, name: "bad\nname" }]) {
    assert.equal((await fetch(endpoint(), { method: "PUT", headers, body: JSON.stringify(invalid) })).status, 400);
  }
  assert.equal((await fetch(`${origin()}/api/sessions/machine%3Atmux%3Aold/annotations`, { method: "PUT", headers, body: JSON.stringify(value) })).status, 404);
  assert.equal((await fetch(`${origin()}/api/commands`, { method: "POST", headers, body: JSON.stringify({
    id: randomUUID(), sessionId: "machine:tmux:old", generation: "g1", kind: "prompt", text: "Not delivered",
  }) })).status, 403);
  service.store.putSession({ ...session, title: "New native title", generation: "g2" });
  assert.equal((await inventory()).sessions[0]?.title, "New native title");
  assert.deepEqual((await inventory()).annotations[session.id], { ...value, revision: 1 });
  await service.close();
  service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  assert.deepEqual((await inventory()).annotations[session.id], { ...value, revision: 1 });
  const reset = await fetch(endpoint(), { method: "PUT", headers, body: JSON.stringify({ name: "", tags: [], revision: 1 }) });
  assert.equal(reset.status, 200);
  assert.deepEqual((await inventory()).annotations[session.id], { name: "", tags: [], revision: 2 });
  assert.equal((await fetch(endpoint(), { method: "PUT", headers, body: JSON.stringify(value) })).status, 409);
  const watch = await fetch(endpoint(), { method: "PUT", headers,
    body: JSON.stringify({ name: "", tags: [], revision: 2, notifyWhenFinish: true }) });
  assert.equal(watch.status, 200);
  const legacyEdit = await fetch(endpoint(), { method: "PUT", headers,
    body: JSON.stringify({ name: "Keep subscription", tags: ["work"], revision: 3 }) });
  assert.equal(legacyEdit.status, 200);
  await service.close();
  service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  assert.deepEqual((await inventory()).annotations[session.id], { name: "Keep subscription", tags: ["work"], revision: 4, notifyWhenFinish: true });
  assert.equal((await fetch(endpoint(), { method: "PUT", headers,
    body: JSON.stringify({ name: "Keep subscription", tags: ["work"], revision: 4, notifyWhenFinish: false }) })).status, 200);
  assert.equal((await inventory()).annotations[session.id]?.notifyWhenFinish, false);
});
