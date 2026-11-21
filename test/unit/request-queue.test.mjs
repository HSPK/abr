import test from "node:test";
import assert from "node:assert/strict";
import { RequestQueue } from "../../web/src/shared/request-queue.ts";

const flush = () => new Promise(resolve => setImmediate(resolve));

test("panel reads cap concurrent requests and never dispatch cancelled queued work", async () => {
  const calls = [], pending = [];
  const queue = new RequestQueue((path, options) => {
    calls.push({ path, options });
    const job = Promise.withResolvers();
    pending.push(job);
    return job.promise;
  }, 2);
  const controller = new AbortController();
  const first = queue.read("/a"), second = queue.read("/b");
  const cancelled = assert.rejects(queue.read("/cancelled", { signal: controller.signal }), { kind: "cancelled" });
  const last = queue.read("/last", { timeoutMs: 2000 });
  assert.deepEqual(calls.map(call => call.path), ["/a", "/b"]);
  controller.abort();
  await cancelled;
  pending[0].resolve("first");
  assert.equal(await first, "first");
  await flush();
  assert.deepEqual(calls.map(call => call.path), ["/a", "/b", "/last"]);
  assert.deepEqual(calls[2].options, { timeoutMs: 2000 });
  pending[1].resolve("second");
  pending[2].resolve("last");
  assert.deepEqual(await Promise.all([second, last]), ["second", "last"]);
});

test("failed reads release queue slots without retry, and clearing drops pending reads", async () => {
  const calls = [], pending = [];
  const queue = new RequestQueue(path => {
    calls.push(path);
    const job = Promise.withResolvers();
    pending.push(job);
    return job.promise;
  }, 1);
  const failure = new Error("History RPC timeout");
  const first = assert.rejects(queue.read("/a"), failure);
  const second = queue.read("/b");
  const cancelled = assert.rejects(queue.read("/never"), { kind: "cancelled" });
  pending[0].reject(failure);
  await first;
  await flush();
  assert.deepEqual(calls, ["/a", "/b"]);
  queue.clear();
  await cancelled;
  pending[1].resolve("done");
  assert.equal(await second, "done");
  assert.deepEqual(calls, ["/a", "/b"]);
});
