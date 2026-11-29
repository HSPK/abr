import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { NativeNavigationReader } from "../../dist/history/native-navigation.js";
import { NativeRangeChanged } from "../../dist/history/native-ranges.js";
import type { Session } from "../../dist/protocol.js";

test("incremental navigation commits only complete scan batches and reuses bounded recent metadata", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-navigation-batch-")), file = await open(join(home, "journal"), "w+");
  t.after(async () => { await file.close(); await rm(home, { recursive: true, force: true }); });
  const session: Session = { id: "fixture:extension:one", nativeSessionId: "one", machineId: "fixture", adapter: "extension",
    generation: "one", title: "Fixture", cwd: home, connected: true, activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false } };
  const records = Array.from({ length: 80 }, (_, i) => ({ id: randomUUID(), timestamp: "2026-11-11T00:00:00.000Z",
    type: "user.message", data: { content: `Question ${i + 1}` } }));
  let fail = true, scans = 0, decodes = 0, batchSize = records.length;
  const reader = new NativeNavigationReader({
    secrets: [],
    scan: async (_file, start, end, visit) => {
      scans++;
      const to = Math.min(end, start + batchSize);
      for (let offset = start; offset < to; offset++) {
        visit({ event: records[offset] }, { offset, length: 1 }, `digest-${offset}`);
        if (fail && offset === start + 3) { fail = false; throw new Error("Interrupted scan"); }
      }
      return to;
    },
    range: () => assert.fail("Dense windows must use indexed positions"),
    decode: async (_file, range) => { decodes++; return { parsed: { event: records[range.offset] }, digest: `digest-${range.offset}` }; },
    remember: () => {},
  });
  const context = { session, file, epoch: "source-one", end: records.length };
  await assert.rejects(reader.overview(context), /Interrupted scan/);
  const overview = await reader.overview(context);
  assert.equal(overview.total, 80);
  assert.equal(scans, 2);
  assert.equal(decodes, 0);
  const tail = await reader.window(context, { offset: 48, limit: 48 });
  assert.deepEqual(tail.entries.map(entry => entry.ordinal), Array.from({ length: 32 }, (_, i) => i + 49));
  assert.equal(decodes, 0);
  tail.entries[0]!.preview = "Caller mutation";
  assert.equal((await reader.window(context, { offset: 48, limit: 48 })).entries[0]?.preview, "Question 49");
  const earlier = await reader.window(context, { offset: 0, limit: 3 });
  assert.equal(earlier.entries[0]?.ordinal, 1);
  assert.equal(decodes, 3, "Older windows still decode and verify their indexed records");
  const middle = await reader.window(context, { offset: 8, limit: 3 });
  assert.deepEqual(middle.entries.map(entry => entry.ordinal), [9, 10, 11]);
  assert.equal(decodes, 6, "Position lookup starts at the requested ordinal, not the beginning");
  assert.doesNotThrow(() => reader.verify(session.id, context.epoch, { offset: 0, length: 1 }, "digest-0"));
  assert.throws(() => reader.verify(session.id, context.epoch, { offset: 0, length: 1 }, "changed"), NativeRangeChanged);
  assert.throws(() => reader.verify(session.id, context.epoch, { offset: 8, length: 2 }, "digest-8"), NativeRangeChanged);
  assert.throws(() => reader.verify(session.id, context.epoch, { offset: 79, length: 1 }, "changed"), NativeRangeChanged);
  batchSize = 2;
  const before = scans, partial = await reader.overview({ ...context, epoch: "source-two" });
  assert.equal(partial.complete, false);
  assert.ok(scans - before <= 4);
  assert.equal(partial.total, (scans - before) * 2);
  assert.equal(partial.scannedThrough, partial.total);
  reader.clear();
});
