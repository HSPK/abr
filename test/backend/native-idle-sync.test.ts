import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fsPromises, { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { NativeHistoryReader } from "../../dist/history/native-history.js";
import { HistorySourceError, type HistoryQuery } from "../../dist/history/history-source.js";
import { sessionKey, type Session } from "../../dist/protocol.js";

const event = (type: string, content: string) => ({
  id: randomUUID(), timestamp: "2026-09-15T12:00:00.000Z", type, data: { content },
});
const encode = (events: ReturnType<typeof event>[]) => events.map(value => JSON.stringify(value) + "\n").join("");

async function fixture(context: TestContext, maxCachedSessions = 32) {
  const home = await mkdtemp(join(process.cwd(), ".abr-native-idle-"));
  const nativeSessionId = randomUUID();
  const directory = join(home, "session-state", nativeSessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "events.jsonl");
  const session: Session = {
    id: sessionKey("fixture", "extension", nativeSessionId), nativeSessionId, machineId: "fixture",
    adapter: "extension", generation: "bridge-generation", title: "Fixture", cwd: home,
    connected: true, activity: "idle", updatedAt: "2026-09-15T12:00:00.000Z",
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  };
  const entries = [event("user.message", "Before"), event("assistant.message", "Answer")];
  await writeFile(path, encode(entries), { mode: 0o600 });
  const reader = new NativeHistoryReader({ copilotHome: home, maxCachedSessions });
  context.after(async () => { reader.close(); await rm(home, { recursive: true, force: true }); });
  const initial = await reader.read(session, { operation: "sync", options: { after: 0, usersAfter: 0 } });
  assert.ok("users" in initial.data);
  const query: Extract<HistoryQuery, { operation: "sync" }> = {
    operation: "sync", historyEpoch: initial.historyEpoch,
    options: { after: initial.data.highWatermark, usersAfter: initial.data.highWatermark },
  };
  return { home, path, directory, session, entries, reader, query };
}

test("identical empty syncs reuse only defensive cursor metadata and changed queries still scan", async context => {
  const f = await fixture(context);
  const initial = await f.reader.read(f.session, f.query);
  assert.ok("users" in initial.data);
  const expected = structuredClone(initial);
  const scans = f.reader.stats().projectionScans;
  initial.data.events.cursor = 999999;
  for (let index = 0; index < 3; index++) {
    const reply = await f.reader.read(f.session, f.query);
    assert.deepEqual(reply, expected);
    assert.ok("users" in reply.data);
    reply.data.users.cursor = 0;
  }
  assert.equal(f.reader.stats().projectionScans, scans);
  assert.equal(f.reader.stats().emptySyncHits, 3);
  assert.equal(f.reader.stats().cachedEmptySyncs, 1);
  const search = { ...f.query, options: { ...f.query.options, q: "absent", searchAfter: f.query.options.after } };
  const searched = await f.reader.read(f.session, search);
  assert.ok("users" in searched.data);
  assert.deepEqual(searched.data.search?.events, []);
  assert.equal(f.reader.stats().projectionScans, scans + 1);
  assert.deepEqual(await f.reader.read(f.session, search), searched);
  assert.equal(f.reader.stats().projectionScans, scans + 1);
  await f.reader.read(f.session, { ...f.query, options: { after: 0, usersAfter: 0 } });
  assert.equal(f.reader.stats().projectionScans, scans + 2);
});

test("committed appends invalidate empty syncs and the first new record is not skipped", async context => {
  const f = await fixture(context);
  await f.reader.read(f.session, f.query);
  const scans = f.reader.stats().projectionScans;
  const added = event("user.message", "Appended");
  const sequence = Buffer.byteLength(encode(f.entries)) + 1;
  await appendFile(f.path, encode([added]));
  const next = await f.reader.read(f.session, f.query);
  assert.ok("users" in next.data);
  assert.equal(next.historyEpoch, f.query.historyEpoch);
  assert.deepEqual(next.data.events.events.map(row => row.event.id), [added.id]);
  assert.equal(next.data.events.events[0]?.sequence, sequence);
  assert.equal(next.data.users.messages[0]?.id, added.id);
  assert.equal(f.reader.stats().projectionScans, scans + 1);
});

test("incomplete tails stay invisible until committed while cached replies retain exact watermarks", async context => {
  const f = await fixture(context);
  const empty = await f.reader.read(f.session, f.query);
  const scans = f.reader.stats().projectionScans;
  const added = event("assistant.message", "Pending");
  await appendFile(f.path, JSON.stringify(added));
  assert.deepEqual(await f.reader.read(f.session, f.query), empty);
  assert.equal(f.reader.stats().projectionScans, scans);
  await appendFile(f.path, "\n");
  const committed = await f.reader.read(f.session, f.query);
  assert.ok("users" in committed.data);
  assert.deepEqual(committed.data.events.events.map(row => row.event.id), [added.id]);
});

test("rewrite, missing sources and bad generations cannot be hidden by an empty sync cache", async context => {
  const f = await fixture(context);
  await f.reader.read(f.session, f.query);
  await assert.rejects(f.reader.read(f.session, {
    ...f.query, options: { ...f.query.options, generation: "not-native" },
  }), error => error instanceof HistorySourceError && error.code === "history_changed");
  const changed = f.entries.map(value => ({ ...value, data: { content: value.data.content.replace("Before", "After!") } }));
  await writeFile(f.path, encode(changed));
  await assert.rejects(f.reader.read(f.session, f.query), error => error instanceof HistorySourceError && error.code === "history_changed");
  await rm(f.path);
  await assert.rejects(f.reader.read(f.session, { operation: "sync", options: { after: 9999, usersAfter: 9999 } }),
    error => error instanceof HistorySourceError && error.code === "history_missing");
});

test("a rewrite between index validation and the read handle cannot reuse an empty reply", async context => {
  const f = await fixture(context);
  await f.reader.read(f.session, f.query);
  const originalOpen = fsPromises.open;
  let armed = true;
  const intercepted = context.mock.method(fsPromises, "open", async (...args: Parameters<typeof originalOpen>) => {
    const handle = await originalOpen(...args);
    if (armed && String(args[0]) === f.path) {
      armed = false;
      const close = handle.close.bind(handle);
      context.mock.method(handle, "close", async () => {
        await close();
        await writeFile(f.path, encode(f.entries.map(value => ({
          ...value, data: { content: value.data.content.replace("Before", "After!") },
        }))));
        const future = new Date(Date.now() + 1000);
        await utimes(f.path, future, future);
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.reader.read(f.session, f.query), error => error instanceof HistorySourceError && error.code === "history_changed");
    assert.equal(f.reader.stats().emptySyncHits, 0);
  } finally {
    intercepted.mock.restore();
    syncBuiltinESMExports();
  }
});

test("empty sync metadata follows active-source eviction and close", async context => {
  const f = await fixture(context, 1);
  await f.reader.read(f.session, f.query);
  assert.equal(f.reader.stats().cachedEmptySyncs, 1);
  const nativeSessionId = randomUUID();
  const directory = join(f.home, "session-state", nativeSessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "events.jsonl"), encode([event("assistant.message", "Other")]), { mode: 0o600 });
  await f.reader.read({ ...f.session, nativeSessionId, id: sessionKey(f.session.machineId, "extension", nativeSessionId) },
    { operation: "sync", options: { after: 0, usersAfter: 0 } });
  assert.equal(f.reader.stats().cachedSessions, 1);
  assert.equal(f.reader.stats().cachedEmptySyncs, 0);
  f.reader.close();
  assert.equal(f.reader.stats().cachedEmptySyncs, 0);
});
