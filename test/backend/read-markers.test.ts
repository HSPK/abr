import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { RuntimeStore } from "../../dist/storage/runtime-store.js";
import type { Session } from "../../dist/protocol.js";

test("read markers survive restarts and reject stale generations, replies and concurrent revisions", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-read-marker-")), path = join(home, "store.sqlite");
  let store = await RuntimeStore.open(path);
  t.after(async () => { await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const machineId = randomUUID(), id = `${machineId}:extension:fixture`;
  const session: Session = { id, machineId, nativeSessionId: "fixture", generation: "one", adapter: "extension",
    title: "Test", cwd: "/", connected: true, activity: "idle", capabilities: { read: true, prompt: true, interrupt: false, terminal: false },
    lastResponse: { id: "reply", completed: true }, updatedAt: new Date().toISOString() };
  store.putSession(session);
  const read = { sessionId: id, generation: "one", responseId: "reply", manualUnread: false, revision: 0 };
  assert.deepEqual(await Promise.all([store.setReadMarker(read), store.setReadMarker({ ...read, manualUnread: true })]),
    [{ revision: 1, responseId: "reply", manualUnread: false }, undefined]);
  assert.deepEqual(await store.setReadMarker(read), { revision: 1, responseId: "reply", manualUnread: false });
  const unread = { ...read, revision: 1, manualUnread: true };
  await store.setReadMarker(unread);
  await store.closeAsync();
  store = await RuntimeStore.open(path);
  const saved = { revision: 2, responseId: "reply", manualUnread: true };
  assert.deepEqual(store.readMarkers()[id], saved);
  store.putSession({ ...session, generation: "two", lastResponse: { id: "next", completed: true } });
  assert.equal(await store.setReadMarker({ ...read, revision: 2, responseId: "next" }), undefined);
  assert.equal(await store.setReadMarker({ ...read, revision: 2, generation: "two" }), undefined);
  assert.deepEqual(store.readMarkers()[id], saved);
});
