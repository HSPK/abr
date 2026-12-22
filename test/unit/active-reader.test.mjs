import test from "node:test";
import assert from "node:assert/strict";
import { ActiveReader } from "../../web/src/features/timeline/active-reader.ts";

function fixture(context) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let session = { id: "one", generation: "g1" }, more = false;
  const reads = [], errors = [], pending = [], settled = [];
  const reader = new ActiveReader({
    current: () => session,
    read: (target, signal) => new Promise((resolve, reject) => reads.push({ target, signal, resolve, reject })),
    more: () => more, pending: value => pending.push(value),
    settled: () => settled.push(session?.id), error: error => errors.push(error),
  });
  context.after(() => reader.clear());
  const tick = async (ms = 0) => {
    context.mock.timers.tick(ms);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { reader, reads, errors, pending, settled, tick,
    select: value => { session = value; }, backlog: value => { more = value; } };
}

test("explicit selection starts the bound read before painting chrome and consumes a pending debounce", async context => {
  const f = fixture(context);
  f.reader.request(40);
  f.reader.request(0, true);
  assert.equal(f.reads.length, 1);
  f.reads[0].resolve(); await f.tick(100);
  assert.equal(f.reads.length, 1);
  assert.equal(f.pending.at(-1), false);
});

test("live notifications share a microtask, then yield to input while draining a backlog", async context => {
  const f = fixture(context);
  f.reader.request();
  f.reader.clear();
  await Promise.resolve();
  assert.equal(f.reads.length, 0);
  f.backlog(true);
  f.reader.request();
  f.reader.request();
  assert.equal(f.reads.length, 0);
  await Promise.resolve();
  assert.equal(f.reads.length, 1);
  f.reads[0].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.reads.length, 2);
  f.reads[1].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.reads.length, 2);
  await f.tick();
  assert.equal(f.reads.length, 3);
});

test("updates during a read coalesce into one immediate follow-up using current metadata", async context => {
  const f = fixture(context);
  f.reader.request(); await f.tick();
  for (let i = 0; i < 10; i++) f.reader.request();
  f.select({ id: "one", generation: "g1", lastResponse: { id: "new", completed: true } });
  await f.tick();
  assert.equal(f.reads.length, 1);
  f.reads[0].resolve(); await f.tick(); await f.tick();
  assert.equal(f.reads.length, 2);
  assert.equal(f.reads[1].target.lastResponse.id, "new");
  assert.equal(f.reads[0].signal.aborted, false, "New events do not cancel useful in-flight reads");
  f.reads[1].resolve(); await f.tick();
  assert.equal(f.pending.at(-1), false);
});

for (const change of ["session", "generation"]) test(`a new ${change} reads immediately without waiting for an obsolete request`, async context => {
  const f = fixture(context);
  f.reader.request(); await f.tick();
  f.select({ id: change === "session" ? "two" : "one", generation: "g2" });
  f.reader.request(); await f.tick();
  assert.equal(f.reads.length, 2);
  assert.equal(f.reads[0].signal.aborted, true);
  f.reads[0].reject(new Error("Late failure")); await f.tick();
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.settled, []);
  assert.equal(f.pending.at(-1), true);
  f.reads[1].resolve(); await f.tick();
  assert.equal(f.settled.length, 1);
});

test("partial pages drain without notification debounce and hidden readers stop", async context => {
  const f = fixture(context);
  f.reader.request(); await f.tick();
  f.backlog(true);
  f.reads[0].resolve(); await f.tick(); await f.tick();
  assert.equal(f.reads.length, 2);
  f.select(null); f.reader.request();
  assert.equal(f.reads[1].signal.aborted, true);
  f.reads[1].resolve(); await f.tick(); await f.tick(1000);
  assert.equal(f.reads.length, 2);
  assert.equal(f.pending.at(-1), false);
  f.select({ id: "one", generation: "g1" });
  f.reader.request(); await f.tick();
  assert.equal(f.reads.length, 3);
});

test("errors surface once, retain read-only retry ownership and never spin on a partial cursor", async context => {
  const f = fixture(context), error = new Error("History read timed out");
  f.reader.request(); await f.tick();
  f.backlog(true);
  f.reads[0].reject(error); await f.tick(); await f.tick(1000);
  assert.deepEqual(f.errors, [error]);
  assert.equal(f.reads.length, 1);
  f.reader.request(); await f.tick();
  assert.equal(f.reads.length, 2, "The explicit history retry can restart the reader");
});
