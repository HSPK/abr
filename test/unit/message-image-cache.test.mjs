import test from "node:test";
import assert from "node:assert/strict";
import { MessageImageReader, rememberOutgoingImages } from "../../web/src/features/timeline/message-image-cache.ts";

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
  reader.clear();
  assert.throws(() => reader.read(outgoing, image, null, signal), /Image preview expired/);
});
