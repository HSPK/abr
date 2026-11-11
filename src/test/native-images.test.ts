import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NativeHistoryReader } from "../native-history.js";
import { sessionKey, type Session } from "../protocol.js";
import type { HistoryImageResult } from "../history-source.js";
import type { HistoryPage } from "../store.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=", "base64");
const event = (type: string, data: unknown) => ({ data, timestamp: "2026-11-08T02:00:00.000Z", id: randomUUID(), type });
async function fixture(context: TestContext, records: ReturnType<typeof event>[]) {
  const home = await mkdtemp(join(process.cwd(), ".abr-native-images-")), id = randomUUID();
  await mkdir(join(home, "session-state", id), { recursive: true });
  let length = 0;
  const positions = new Map<string, number>();
  const text = records.map(record => {
    positions.set(record.id, length + 1);
    const line = JSON.stringify(record) + "\n"; length += Buffer.byteLength(line); return line;
  }).join("");
  await writeFile(join(home, "session-state", id, "events.jsonl"), text);
  const reader = new NativeHistoryReader({ copilotHome: home, maxRecordBytes: 1024 });
  const session: Session = { id: sessionKey("fixture", "extension", id), nativeSessionId: id, machineId: "fixture", adapter: "extension",
    generation: "one", title: "Images", cwd: home, connected: true, activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false } };
  context.after(async () => { reader.close(); await rm(home, { recursive: true, force: true }); });
  return { reader, session, positions };
}
test("native image bytes are fetched separately from bounded message metadata, including late headers", async context => {
  const bytes = Buffer.concat([png, Buffer.alloc(260 * 1024)]), data = bytes.toString("base64");
  const assetId = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const asset = event("session.binary_asset", { data, mimeType: "image/png", byteLength: bytes.length, assetId, type: "image" });
  const message = event("user.message", { content: "Inspect this image", parentAgentTaskId: "telemetry-parent",
    attachments: [{ type: "blob", displayName: "picture", mimeType: "image/png", assetId, byteLength: bytes.length }] });
  const f = await fixture(context, [asset, message]);
  const history = await f.reader.read(f.session, { operation: "history", options: { limit: 10, compact: true, visible: true } });
  const page = history.data as HistoryPage;
  assert.equal(page.events.length, 1);
  assert.deepEqual(page.events[0]!.event.data.images, [{ index: 0, name: "picture", mimeType: "image/png" }]);
  assert.ok(JSON.stringify(page).length < 4096);
  const reply = await f.reader.read(f.session, { operation: "image", historyEpoch: history.historyEpoch, eventId: message.id,
    sequence: f.positions.get(message.id)!, index: 0 });
  assert.deepEqual(reply.data, { status: "ready", data, mimeType: "image/png", width: 1, height: 1 });
  await assert.rejects(f.reader.read(f.session, { operation: "image", eventId: asset.id, sequence: f.positions.get(asset.id)!, index: 0 }));
});
test("old referenced images use progressing bounded lookups instead of blocking conversation paging", async context => {
  const assetId = `sha256:${createHash("sha256").update(png).digest("hex")}`;
  const asset = event("session.binary_asset", { assetId, data: png.toString("base64"), mimeType: "image/png", byteLength: png.length, type: "image" });
  const filler = event("tool.execution_complete", { result: { content: "x".repeat(12 * 1024 * 1024) } });
  const message = event("user.message", { content: "", attachments: [{ type: "blob", displayName: "old-image", assetId, mimeType: "image/png" }] });
  const f = await fixture(context, [asset, filler, message]);
  const query = { operation: "image" as const, eventId: message.id, sequence: f.positions.get(message.id)!, index: 0 };
  const first = await f.reader.read(f.session, query);
  assert.equal((first.data as HistoryImageResult).status, "pending");
  const before = (first.data as Extract<HistoryImageResult, { status: "pending" }>).before;
  assert.ok(before < query.sequence - 1);
  const next = await f.reader.read(f.session, { ...query, historyEpoch: first.historyEpoch, before });
  assert.equal((next.data as HistoryImageResult).status, "ready");
});
test("image access never follows arbitrary paths or exposes internal user envelopes", async context => {
  const path = event("user.message", { content: "Not retained", attachments: [{ type: "file", path: "/etc/passwd", mimeType: "image/png" }] });
  const internal = event("user.message", { source: "agent-private", content: "", attachments: [{ type: "blob", data: png.toString("base64"), mimeType: "image/png" }] });
  const f = await fixture(context, [path, internal]);
  for (const message of [path, internal]) await assert.rejects(f.reader.read(f.session, {
    operation: "image", eventId: message.id, sequence: f.positions.get(message.id)!, index: 0,
  }), /unavailable/);
});
