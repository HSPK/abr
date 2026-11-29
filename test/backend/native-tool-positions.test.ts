import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fsPromises, { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { NativeHistoryReader } from "../../dist/history/native-history.js";
import { HistorySourceError } from "../../dist/history/history-source.js";
import { sessionKey, type Session } from "../../dist/protocol.js";

const event = (type: string, data: Record<string, unknown>, agentId?: string) => ({
  id: randomUUID(), timestamp: "2026-09-15T12:00:00.000Z", type, data, ...(agentId ? { agentId } : {}),
});
const pair = (id: string, agentId?: string) => [
  event("tool.execution_start", { toolCallId: id, toolName: "bash", arguments: "read-only argument" }, agentId),
  event("tool.execution_complete", { toolCallId: id, success: true, result: { content: "before" } }, agentId),
];
const encode = (events: ReturnType<typeof event>[]) => events.map(value => JSON.stringify(value) + "\n").join("");

async function fixture(context: TestContext, records = pair("call"), maxCachedSessions = 32) {
  const home = await mkdtemp(join(process.cwd(), ".abr-native-tool-positions-"));
  const nativeSessionId = randomUUID();
  const directory = join(home, "session-state", nativeSessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "events.jsonl");
  await writeFile(path, encode(records), { mode: 0o600 });
  const session: Session = {
    id: sessionKey("fixture", "extension", nativeSessionId), nativeSessionId, machineId: "fixture",
    adapter: "extension", generation: "binding", title: "Fixture", cwd: home, connected: true, activity: "idle",
    updatedAt: "2026-09-15T12:00:00.000Z", capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  };
  let allowed = true;
  const reader = new NativeHistoryReader({ copilotHome: home, maxCachedSessions, canReadToolDetails: async () => allowed });
  context.after(async () => { reader.close(); await rm(home, { recursive: true, force: true }); });
  const read = async (toolCallId = "call", agentId?: string) => {
    const result = await reader.read(session, { operation: "tool-details", toolCallId, ...(agentId ? { agentId } : {}) });
    assert.ok("tool" in result.data);
    return result;
  };
  return { home, path, session, records, reader, read, allow: (value: boolean) => { allowed = value; } };
}

test("verified tool positions avoid repeated scans but reread content and access settings", async context => {
  const f = await fixture(context);
  const first = await f.read();
  assert.ok("tool" in first.data && first.data.tool);
  assert.equal(first.data.tool.output, "before");
  first.data.tool.output = "caller mutation";
  const second = await f.read();
  assert.ok("tool" in second.data);
  assert.equal(second.data.tool?.output, "before");
  assert.equal(f.reader.stats().toolLookupScans, 1);
  assert.equal(f.reader.stats().toolLookupHits, 1);
  f.allow(false);
  const disabled = await f.read();
  assert.ok("tool" in disabled.data);
  assert.equal(disabled.data.tool?.output, undefined);
  assert.equal(disabled.data.tool?.detailsCaptured, false);
  f.allow(true);
  const enabled = await f.read();
  assert.ok("tool" in enabled.data);
  assert.equal(enabled.data.tool?.output, "before");
  assert.equal(f.reader.stats().toolLookupScans, 1);
});

test("append invalidates positions and preserves completion and agent ambiguity checks", async context => {
  const records = pair("call", "agent-a");
  const f = await fixture(context, records.slice(0, 1));
  await f.read();
  await appendFile(f.path, encode(records.slice(1)));
  const completed = await f.read();
  assert.ok("tool" in completed.data);
  assert.equal(completed.data.tool?.output, "before");
  assert.equal(f.reader.stats().toolLookupScans, 2);
  await appendFile(f.path, encode(pair("call", "agent-b")));
  const ambiguous = await f.read();
  assert.ok("tool" in ambiguous.data);
  assert.equal(ambiguous.data.status, "unavailable");
  const scoped = await f.read("call", "agent-a");
  assert.ok("tool" in scoped.data);
  assert.equal(scoped.data.tool?.agentId, "agent-a");
  const scopedAgain = await f.read("call", "agent-a");
  assert.deepEqual(scopedAgain, scoped);
});

test("a rewrite between index checking and record reading cannot serve cached positions", async context => {
  const f = await fixture(context);
  const first = await f.read();
  const originalOpen = fsPromises.open;
  let armed = true;
  const intercepted = context.mock.method(fsPromises, "open", async (...args: Parameters<typeof originalOpen>) => {
    const handle = await originalOpen(...args);
    if (armed && String(args[0]) === f.path) {
      armed = false;
      const close = handle.close.bind(handle);
      context.mock.method(handle, "close", async () => {
        await close();
        await writeFile(f.path, encode(f.records).replace("before", "after!"));
        const future = new Date(Date.now() + 1000);
        await utimes(f.path, future, future);
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.reader.read(f.session, { operation: "tool-details", toolCallId: "call", historyEpoch: first.historyEpoch }),
      error => error instanceof HistorySourceError && error.code === "history_changed");
    assert.equal(f.reader.stats().toolLookupHits, 0);
  } finally { intercepted.mock.restore(); syncBuiltinESMExports(); }
  const updated = await f.read();
  assert.ok("tool" in updated.data);
  assert.equal(updated.data.tool?.output, "after!");
  await rm(f.path);
  await assert.rejects(f.read(), error => error instanceof HistorySourceError && error.code === "history_missing");
});

test("tool position retention is LRU-bounded per active source", async context => {
  const f = await fixture(context, Array.from({ length: 65 }, (_, index) => pair(`call-${index}`)).flat());
  for (let index = 0; index < 65; index++) await f.read(`call-${index}`);
  assert.equal(f.reader.stats().cachedToolPositions, 64);
  const scans = f.reader.stats().toolLookupScans;
  await f.read("call-64");
  assert.equal(f.reader.stats().toolLookupScans, scans);
  await f.read("call-0");
  assert.equal(f.reader.stats().toolLookupScans, scans + 1);
  assert.equal(f.reader.stats().cachedToolPositions, 64);
  f.reader.close();
  assert.equal(f.reader.stats().cachedToolPositions, 0);
});

test("source eviction releases tool positions", async context => {
  const f = await fixture(context, pair("call"), 1);
  await f.read();
  assert.equal(f.reader.stats().cachedToolPositions, 1);
  const nativeSessionId = randomUUID();
  const directory = join(f.home, "session-state", nativeSessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "events.jsonl"), encode(pair("other")), { mode: 0o600 });
  await f.reader.read({ ...f.session, nativeSessionId, id: sessionKey(f.session.machineId, "extension", nativeSessionId) },
    { operation: "history", options: { tail: true, limit: 1 } });
  assert.equal(f.reader.stats().cachedToolPositions, 0);
});
