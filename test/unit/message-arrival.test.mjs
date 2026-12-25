import test from "node:test";
import assert from "node:assert/strict";
import { MessageArrival } from "../../web/src/features/timeline/message-arrival.ts";

const message = (sequence, key = `event:${sequence}`, extra = {}) => ({
  sequence, key, revision: "1", event: { id: key, type: "assistant.message", data: {} }, ...extra,
});
function fixture(context) {
  const previous = { matchMedia: globalThis.matchMedia, getComputedStyle: globalThis.getComputedStyle, document: globalThis.document };
  const media = { matches: false, addEventListener(_type, listener) { this.change = listener; },
    removeEventListener(_type, listener) { if (this.change === listener) this.change = undefined; } };
  globalThis.matchMedia = () => media;
  globalThis.document = { documentElement: {} };
  globalThis.getComputedStyle = () => ({ getPropertyValue: name => name === "--motion-message" ? "280ms" : "200ms" });
  const arrival = new MessageArrival(), played = [], windows = [];
  const list = { visible: true, following: true, interacting: false, mounted: new Set(), cache: new Map(),
    rows: { animate(frames, options) {
      windows.push({ frames, options });
      return { finished: Promise.resolve(), cancel() {} };
    } } };
  const update = (items, { enabled = true, ready = true, replacements = new Set() } = {}) => {
    arrival.prepare(items, ready, enabled, replacements);
    list.mounted = new Set(items.map(item => item.key));
    for (const item of items) list.cache.set(item.key, { wrapper: { animate(frames, options) {
      const animation = { key: item.key, frames, options, cancelled: false, finished: new Promise(() => {}),
        cancel() { this.cancelled = true; } };
      played.push(animation);
      return animation;
    } } });
    arrival.play(list);
  };
  context.after(() => {
    arrival.clear();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return { arrival, list, media, played, windows, update };
}

test("history fades as a single window, then only appended messages enter", context => {
  const f = fixture(context), old = message(10), fresh = message(11);
  f.update([], { ready: false });
  f.update([old]);
  assert.equal(f.windows.length, 1);
  assert.equal(f.played.length, 0);
  f.update([old, fresh]);
  assert.deepEqual(f.played.map(item => item.key), [fresh.key]);
  f.update([old, { ...fresh, revision: "full-body" }]);
  f.update([message(9), old, fresh]);
  f.update([fresh]);
  f.update([old, fresh]);
  assert.equal(f.played.length, 1);
  assert.equal(f.windows.length, 1);
  assert.ok(f.windows[0].frames[0].opacity > f.played[0].frames[0].opacity);
  assert.ok(f.played[0].frames[0].opacity > .5);
});

test("local messages enter once, exact native handoffs do not, and replies still enter after local sequence numbers", context => {
  const f = fixture(context), old = message(10);
  const outgoing = message(Number.MAX_SAFE_INTEGER - 100, "outgoing:command", { localCommandId: "command" });
  const native = message(11), reply = message(12);
  f.update([old]);
  f.update([old, outgoing]);
  f.update([old, native], { replacements: new Set([native.event.id]) });
  f.update([old, native, reply]);
  assert.deepEqual(f.played.map(item => item.key), [outgoing.key, reply.key]);
  assert.deepEqual(f.played[0].frames, f.played[1].frames);
  assert.deepEqual(f.played[0].options, f.played[1].options);
});

test("historical reading, view restoration and a new session suppress entrance effects", context => {
  const f = fixture(context);
  f.update([message(10)]);
  f.update([message(10), message(11)], { enabled: false });
  f.update([message(10), message(11)]);
  f.arrival.clear();
  f.update([message(50)]);
  assert.equal(f.played.length, 0);
  f.update([message(50), message(51)]);
  assert.equal(f.played.length, 1);
  f.list.following = false;
  f.arrival.play(f.list);
  assert.equal(f.played[0].cancelled, true);
});

test("reduced motion skips new effects and immediately cancels active ones", context => {
  const f = fixture(context);
  f.update([message(1)]);
  f.media.matches = true;
  f.update([message(1), message(2)]);
  assert.equal(f.played.length, 0);
  f.media.matches = false;
  f.update([message(1), message(2), message(3)]);
  assert.equal(f.played.length, 1);
  f.media.matches = true;
  f.media.change();
  assert.equal(f.played[0].cancelled, true);
});

test("tool updates and large bursts cannot create unbounded entrance animations", context => {
  const f = fixture(context);
  f.update([message(1)]);
  f.arrival.stop();
  f.update([message(1), message(2, "tool", { tool: {} })]);
  assert.equal(f.played.length, 0);
  f.update(Array.from({ length: 60 }, (_, index) => message(index + 3)));
  assert.equal(f.played.length, 8);
  f.update(Array.from({ length: 60 }, (_, index) => message(index + 63)));
  assert.equal(f.played.length, 8);
});

test("clearing a panel releases its reduced-motion listener", context => {
  const f = fixture(context);
  f.update([message(1)]);
  f.update([message(1), message(2)]);
  assert.equal(typeof f.media.change, "function");
  f.arrival.clear();
  assert.equal(f.media.change, undefined);
});
