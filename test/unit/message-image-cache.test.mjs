import test from "node:test";
import assert from "node:assert/strict";
import { MessageImageReader, rememberOutgoingImages } from "../../web/src/features/timeline/message-image-cache.ts";
import { MAX_HISTORY_IMAGE_BYTES, MAX_HISTORY_IMAGE_TOTAL_BYTES } from "../../extensions/copilot/message-images.mjs";

const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=";
const entry = { sequence: 5, event: { id: "image-message", sessionId: "session" } };
const image = { index: 0, name: "reference.png", mimeType: "image/png" };

test("cached native images supply their dimensions synchronously without crossing history epochs", async t => {
  const requests = [];
  const reader = new MessageImageReader(async url => {
    requests.push(url);
    return { historyEpoch: new URL(url, "http://localhost").searchParams.get("historyEpoch"),
      status: "ready", data, mimeType: image.mimeType };
  });
  t.after(() => reader.clear());
  const signal = new AbortController().signal;
  const pending = reader.read(entry, image, "original", signal);
  assert.ok(pending instanceof Promise);
  const picture = await pending;
  assert.equal(picture.width, 1);
  assert.equal(picture.height, 1);
  assert.equal(reader.read(entry, image, "original", signal), picture);
  assert.equal(requests.length, 1);
  assert.throws(() => reader.read(entry, image, "original", AbortSignal.abort()), { name: "AbortError" });
  const rewritten = reader.read(entry, image, "rewritten", signal);
  assert.ok(rewritten instanceof Promise);
  assert.notEqual(await rewritten, picture);
  assert.equal(requests.length, 2);
});

test("outgoing images are available on first layout and clearing removes synchronous previews", t => {
  const reader = new MessageImageReader(() => assert.fail("Outgoing previews must not fetch history"));
  t.after(() => reader.clear());
  rememberOutgoingImages("command", [{ name: image.name, mimeType: image.mimeType, data }]);
  const outgoing = { ...entry, localCommandId: "command" };
  const signal = new AbortController().signal;
  const picture = reader.read(outgoing, image, null, signal);
  assert.equal(picture.width, 1);
  assert.equal(picture.height, 1);
  rememberOutgoingImages("command", [{ name: image.name, mimeType: image.mimeType, data }]);
  assert.equal(reader.read(outgoing, image, null, signal), picture);
  assert.throws(() => rememberOutgoingImages("command", [{ mimeType: image.mimeType, data: "bm90IGFuIGltYWdl" }]), /Invalid image/);
  reader.clear();
  assert.throws(() => reader.read(outgoing, image, null, signal), /Image preview expired/);
});

test("concurrent and queued readers share one native picture without revoking published URLs", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const from = t.mock.method(Uint8Array, "from");
  const pending = [], requests = [];
  const reply = { historyEpoch: "original", status: "ready", data, mimeType: image.mimeType };
  const reader = new MessageImageReader(url => {
    requests.push(url);
    if (pending.length >= 2) return Promise.resolve(reply);
    const job = Promise.withResolvers(); pending.push(job);
    return job.promise;
  });
  t.after(() => reader.clear());
  const reads = Array.from({ length: 16 }, () => reader.read(entry, image, "original", new AbortController().signal));
  assert.equal(requests.length, 2);
  pending[0].resolve(reply); const first = await reads[0];
  pending[1].resolve(reply); await reads[1];
  for (let turn = 0; turn < 8; turn++) {
    t.mock.timers.tick(50);
    await new Promise(resolve => setImmediate(resolve));
  }
  const pictures = await Promise.all(reads);
  assert.equal(requests.length, 2);
  assert.ok(pictures.every(picture => picture === first));
  assert.equal(from.mock.callCount(), 0, "Native images must not use a generic mapped byte conversion");
  assert.equal(Buffer.from(await (await fetch(first.url)).arrayBuffer()).toString("base64"), data);
});

test("queued image reads revalidate cancellation and binding before using a warmed cache", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of ["abort", "clear"]) {
    const pending = [], controller = new AbortController();
    const reader = new MessageImageReader(() => {
      const job = Promise.withResolvers(); pending.push(job);
      return job.promise;
    });
    t.after(() => reader.clear());
    const active = Array.from({ length: 2 }, () => reader.read(entry, image, "original", new AbortController().signal));
    const queued = assert.rejects(reader.read(entry, image, "original", controller.signal),
      action === "abort" ? { name: "AbortError" } : /Image binding changed/);
    for (const job of pending) job.resolve({ historyEpoch: "original", status: "ready", data, mimeType: image.mimeType });
    await Promise.all(active);
    if (action === "abort") controller.abort(); else reader.clear();
    t.mock.timers.tick(50);
    await queued;
    assert.equal(pending.length, 2);
  }
});

const largeImage = Buffer.concat([Buffer.from(data, "base64"), Buffer.alloc(480078 - Buffer.from(data, "base64").length)]);
const slice = (offset, patch = {}) => ({ historyEpoch: "original", status: "chunk", offset, byteLength: largeImage.length,
  mimeType: "image/png", width: 1, height: 1, data: largeImage.subarray(offset, offset + MAX_HISTORY_IMAGE_BYTES).toString("base64"), ...patch });

test("two images load independently and larger native assets are reassembled without resending commands", async t => {
  const requests = [];
  const reader = new MessageImageReader(async (url, options) => {
    const parsed = new URL(url, "http://localhost");
    requests.push({ path: parsed.pathname, offset: parsed.searchParams.get("offset"), method: options?.method ?? "GET" });
    return parsed.pathname.endsWith("/0") ? { historyEpoch: "original", status: "ready", data, mimeType: "image/png" }
      : slice(Number(parsed.searchParams.get("offset") ?? 0));
  });
  t.after(() => reader.clear());
  const signal = new AbortController().signal, second = { ...image, index: 1 };
  const [small, large] = await Promise.all([reader.read(entry, image, "original", signal), reader.read(entry, second, "original", signal)]);
  assert.equal(small.bytes, Buffer.from(data, "base64").length);
  assert.equal(large.bytes, largeImage.length);
  assert.deepEqual(Buffer.from(await (await fetch(large.url)).arrayBuffer()), largeImage);
  assert.equal(reader.read(entry, second, "original", signal), large);
  assert.deepEqual(requests.map(r => [r.path.endsWith("/1"), r.offset, r.method]),
    [[false, null, "GET"], [true, null, "GET"], [true, String(MAX_HISTORY_IMAGE_BYTES), "GET"]]);
});

test("image chunks reject changed bindings, inconsistent metadata, invalid cursors and oversize transfers without caching partial bytes", async t => {
  for (const patch of [
    { historyEpoch: "rewritten" }, { offset: 0 }, { byteLength: largeImage.length + 1 },
    { byteLength: MAX_HISTORY_IMAGE_TOTAL_BYTES + 1 }, { mimeType: "image/jpeg" }, { width: 2 },
    { data: Buffer.from([1]).toString("base64") },
  ]) {
    let invalid = true;
    const offsets = [], signal = new AbortController().signal;
    const reader = new MessageImageReader(async url => {
      const offset = Number(new URL(url, "http://localhost").searchParams.get("offset") ?? 0);
      offsets.push(offset);
      return slice(offset, offset && invalid ? patch : {});
    });
    t.after(() => reader.clear());
    await assert.rejects(reader.read(entry, image, "original", signal), /[Ii]mage/);
    assert.deepEqual(offsets, [0, MAX_HISTORY_IMAGE_BYTES]);
    invalid = false;
    assert.equal((await reader.read(entry, image, "original", signal)).bytes, largeImage.length);
    assert.deepEqual(offsets, [0, MAX_HISTORY_IMAGE_BYTES, 0, MAX_HISTORY_IMAGE_BYTES]);
  }
});

test("session changes and cancellation during chunked image reads cannot publish the old image", async t => {
  for (const action of ["clear", "abort"]) {
    const controller = new AbortController();
    const reader = new MessageImageReader(async url => {
      const offset = Number(new URL(url, "http://localhost").searchParams.get("offset") ?? 0);
      if (offset) { if (action === "clear") reader.clear(); else controller.abort(); }
      return slice(offset);
    });
    t.after(() => reader.clear());
    await assert.rejects(reader.read(entry, image, "original", controller.signal), /source changed/);
  }
});
