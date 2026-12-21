import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, Hash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NativeHistoryReader } from "../../dist/history/native-history.js";
import { NativeImageBytes } from "../../dist/history/native-image-bytes.js";
import { sessionKey, type Session } from "../../dist/protocol.js";
import { HISTORY_REPLY_BUDGET, type HistoryImageResult } from "../../dist/history/history-source.js";
import { validateHistoryReply } from "../../dist/history/history-rpc.js";
import { imageToken, MAX_HISTORY_IMAGE_BYTES } from "../../extensions/copilot/message-images.mjs";
import type { HistoryPage, UserMessagesPage } from "../../dist/storage/store.js";
import type { UserOverview, UserWindow } from "../../dist/protocol/navigation-protocol.js";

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
test("zero-offset native images reuse the bounded format prefix instead of copying delivery bytes twice", context => {
  const copies = context.mock.method(Buffer, "from");
  const concatenations = context.mock.method(Buffer, "concat");
  for (const length of [128 * 1024, MAX_HISTORY_IMAGE_BYTES + 37]) {
    const bytes = Buffer.alloc(length);
    for (let index = 0; index < bytes.length; index++) bytes[index] = index % 256;
    png.copy(bytes);
    const encoded = bytes.toString("base64");
    const beforeCopies = copies.mock.callCount(), beforeConcatenations = concatenations.mock.callCount();
    const image = new NativeImageBytes(0);
    image.consume(encoded, true);
    const result = image.finish("image/png", bytes.length);
    assert.equal(result.status, length <= MAX_HISTORY_IMAGE_BYTES ? "ready" : "chunk");
    if (result.status !== "ready" && result.status !== "chunk") assert.fail("Expected image bytes");
    assert.equal(result.data, bytes.subarray(0, MAX_HISTORY_IMAGE_BYTES).toString("base64"));
    assert.deepEqual({
      retainedCopies: copies.mock.calls.slice(beforeCopies).filter(call => Buffer.isBuffer(call.arguments[0])).length,
      concatenations: concatenations.mock.callCount() - beforeConcatenations,
    }, { retainedCopies: 1, concatenations: 1 });
  }
});

test("message navigation strips known image tokens before clipping and preserves sparse attachment indices", async context => {
  const name = `image-${randomUUID()}`;
  const message = event("user.message", {
    content: `${imageToken(name).repeat(5)}Inspect this`,
    attachments: [{ type: "file", mimeType: "text/plain" },
      { type: "blob", displayName: name, mimeType: "image/png", data: png.toString("base64") }],
  });
  const f = await fixture(context, [message]);
  for (const query of [{ operation: "user-messages", options: { limit: 10 } }, { operation: "user-overview" },
    { operation: "user-window", options: { offset: 0, q: "inspect" } }] as const) {
    const reply = await f.reader.read(f.session, query);
    validateHistoryReply(f.session, query, reply);
    const data = reply.data as UserMessagesPage | UserOverview | UserWindow;
    const row = ("messages" in data ? data.messages : "samples" in data ? data.samples : data.entries)[0]!;
    assert.equal(row.preview, "Inspect this");
    assert.deepEqual(row.imageIndices, [1]);
    assert.doesNotMatch(JSON.stringify(row), /abr-image:|iVBOR/);
  }
});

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
test("edited image references resolve their exact native asset without treating the source hash as the edited digest", async context => {
  const sourceId = `sha256:${createHash("sha256").update(png).digest("hex")}`;
  const bytes = Buffer.concat([png, Buffer.alloc(260 * 1024)]);
  const data = bytes.toString("base64"), assetId = `image-edit:${sourceId}`;
  const source = event("session.binary_asset", { assetId: sourceId, data: png.toString("base64"), mimeType: "image/png", byteLength: png.length });
  const edited = event("session.binary_asset", { assetId, data, mimeType: "image/png", byteLength: bytes.length });
  const message = event("user.message", { content: "", attachments: [
    { type: "blob", displayName: "edited-picture", mimeType: "image/png", assetId, byteLength: bytes.length },
    { type: "blob", displayName: "original-picture", mimeType: "image/png", assetId: sourceId },
  ] });
  const f = await fixture(context, [source, edited, message]);
  const query = { operation: "image" as const, eventId: message.id, sequence: f.positions.get(message.id)! };
  assert.deepEqual((await f.reader.read(f.session, { ...query, index: 0 })).data,
    { status: "ready", data, mimeType: "image/png", width: 1, height: 1 });
  assert.deepEqual((await f.reader.read(f.session, { ...query, index: 1 })).data,
    { status: "ready", data: png.toString("base64"), mimeType: "image/png", width: 1, height: 1 });
});
test("two-image messages retain an edited image larger than one history reply", async context => {
  const bytes = Buffer.concat([png, Buffer.alloc(480078 - png.length)]);
  const assetId = `image-edit:sha256:${createHash("sha256").update("source image").digest("hex")}`;
  const asset = event("session.binary_asset", { assetId, data: bytes.toString("base64"), mimeType: "image/png", byteLength: bytes.length });
  const message = event("user.message", { content: "", attachments: [
    { type: "blob", data: png.toString("base64"), mimeType: "image/png" },
    { type: "blob", assetId, mimeType: "image/png", byteLength: bytes.length },
  ] });
  const f = await fixture(context, [asset, message]);
  const query = { operation: "image" as const, eventId: message.id, sequence: f.positions.get(message.id)! };
  const [first, second] = await Promise.all([
    f.reader.read(f.session, { ...query, index: 0 }),
    f.reader.read(f.session, { ...query, index: 1 }),
  ]);
  assert.equal((first.data as HistoryImageResult).status, "ready");
  const chunks: Buffer[] = [];
  let reply = second, offset = 0;
  for (;;) {
    const data = reply.data as HistoryImageResult;
    assert.equal(data.status, "chunk");
    if (data.status !== "chunk") assert.fail("Expected a bounded image chunk");
    assert.equal(data.offset, offset);
    assert.equal(data.byteLength, bytes.length);
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) < HISTORY_REPLY_BUDGET);
    validateHistoryReply(f.session, { ...query, index: 1, offset, historyEpoch: second.historyEpoch }, reply);
    const chunk = Buffer.from(data.data, "base64");
    assert.equal(chunk.length, Math.min(MAX_HISTORY_IMAGE_BYTES, bytes.length - offset));
    chunks.push(chunk); offset += chunk.length;
    if (offset === bytes.length) break;
    reply = await f.reader.read(f.session, { ...query, index: 1, offset, historyEpoch: second.historyEpoch });
  }
  assert.deepEqual(Buffer.concat(chunks), bytes);
  await assert.rejects(f.reader.read(f.session, { ...query, index: 0, offset: 1 }), /continuation chunks/);
  await assert.rejects(f.reader.read(f.session, { ...query, index: 1, offset }), /outside/);
  await assert.rejects(f.reader.read(f.session, { ...query, index: 1, offset: MAX_HISTORY_IMAGE_BYTES,
    historyEpoch: "old-epoch" }), /changed/);
});
test("large inline attachments stream independently and corrupted referenced tails are rejected before returning a chunk", async context => {
  const bytes = Buffer.concat([png, Buffer.alloc(480078 - png.length)]);
  const message = event("user.message", { attachments: [
    { type: "blob", data: bytes.toString("base64"), mimeType: "image/png" },
    { type: "blob", data: png.toString("base64"), mimeType: "image/png" },
  ] });
  const f = await fixture(context, [message]);
  const query = { operation: "image" as const, eventId: message.id, sequence: f.positions.get(message.id)! };
  const first = (await f.reader.read(f.session, { ...query, index: 0 })).data as HistoryImageResult;
  assert.equal(first.status, "chunk");
  assert.equal(((await f.reader.read(f.session, { ...query, index: 1 })).data as HistoryImageResult).status, "ready");
  const tail = (await f.reader.read(f.session, { ...query, index: 0, offset: MAX_HISTORY_IMAGE_BYTES })).data as HistoryImageResult;
  assert.equal(tail.status, "chunk");
  if (first.status !== "chunk" || tail.status !== "chunk") assert.fail("Expected image slices");
  assert.deepEqual(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(tail.data, "base64")]), bytes);
  const assetId = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  bytes[bytes.length - 1] = 1;
  const asset = event("session.binary_asset", { assetId, data: bytes.toString("base64"), mimeType: "image/png", byteLength: bytes.length });
  const reference = event("user.message", { attachments: [{ type: "blob", assetId, mimeType: "image/png" }] });
  const corrupted = await fixture(context, [asset, reference]);
  await assert.rejects(corrupted.reader.read(corrupted.session, { operation: "image",
    eventId: reference.id, sequence: corrupted.positions.get(reference.id)!, index: 0 }), /unavailable/);
});
test("image aliases do not weaken ordinary digest, MIME or byte length validation", async context => {
  const sourceId = `sha256:${createHash("sha256").update("different bytes").digest("hex")}`;
  const variants = [
    { assetId: sourceId, mimeType: "image/png", byteLength: png.length },
    { assetId: `image-edit:${sourceId}`, mimeType: "image/png", byteLength: png.length + 1 },
    { assetId: `image-edit:${sourceId}`, mimeType: "image/jpeg", byteLength: png.length },
    { assetId: `unknown:${sourceId}`, mimeType: "image/png", byteLength: png.length },
  ];
  for (const metadata of variants) {
    const asset = event("session.binary_asset", { ...metadata, data: png.toString("base64") });
    const message = event("user.message", { content: "", attachments: [
      { type: "blob", mimeType: "image/png", assetId: metadata.assetId },
    ] });
    const f = await fixture(context, [asset, message]);
    await assert.rejects(f.reader.read(f.session, { operation: "image", eventId: message.id,
      sequence: f.positions.get(message.id)!, index: 0 }), /unavailable/);
  }
});
test("native image payload hashing is limited to canonical digest references", async context => {
  const digest = `sha256:${createHash("sha256").update(png).digest("hex")}`;
  const updates = context.mock.method(Hash.prototype, "update");
  for (const assetId of [undefined, digest, `image-edit:${digest}`]) {
    const metadata = { mimeType: "image/png", byteLength: png.length, assetId };
    const asset = event("session.binary_asset", { ...metadata, data: png.toString("base64") });
    const message = event("user.message", { attachments: [
      { type: "blob", ...metadata, ...(assetId ? {} : { data: png.toString("base64") }) },
    ] });
    const f = await fixture(context, assetId ? [asset, message] : [message]);
    const before = updates.mock.callCount();
    const reply = await f.reader.read(f.session, { operation: "image", eventId: message.id,
      sequence: f.positions.get(message.id)!, index: 0 });
    assert.equal((reply.data as HistoryImageResult).status, "ready");
    const payloadHashes = updates.mock.calls.slice(before).filter(call => Buffer.isBuffer(call.arguments[0]) && call.arguments[0].equals(png));
    assert.equal(payloadHashes.length, assetId === digest ? 1 : 0);
  }
});
test("image access never follows arbitrary paths or exposes internal user envelopes", async context => {
  const path = event("user.message", { content: "Not retained", attachments: [{ type: "file", path: "/etc/passwd", mimeType: "image/png" }] });
  const internal = event("user.message", { source: "agent-private", content: "", attachments: [{ type: "blob", data: png.toString("base64"), mimeType: "image/png" }] });
  const f = await fixture(context, [path, internal]);
  for (const message of [path, internal]) await assert.rejects(f.reader.read(f.session, {
    operation: "image", eventId: message.id, sequence: f.positions.get(message.id)!, index: 0,
  }), /unavailable/);
});
