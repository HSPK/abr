import test from "node:test";
import assert from "node:assert/strict";
import { navigationBuckets, ordinalAtPosition } from "../../web/src/features/timeline/navigation-model.ts";
import { UserNavigation } from "../../web/src/features/timeline/user-navigation.ts";

const entry = (ordinal, sequence = ordinal) => ({ ordinal, sequence, id: String(ordinal), sessionId: "session",
  generation: "native:epoch", timestamp: "2026-01-01T00:00:00.000Z", preview: `Question ${ordinal}` });

test("frequent timeline refreshes cannot postpone the first overview request indefinitely", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const navigation = { timeline: { visible: true, session: { id: "session" }, historyEpoch: "epoch", sourceUnavailable: false,
    rangedHistory: false }, overview: null, pump: () => {
      if (navigation.running) return;
      navigation.running = true; navigation.pendingOverview = false; calls++;
    } };
  for (let index = 0; index < 4; index++) {
    UserNavigation.prototype.scheduleOverview.call(navigation);
    context.mock.timers.tick(100);
  }
  assert.equal(calls, 1);
});

test("overview geometry follows message order rather than record byte sizes", () => {
  const buckets = navigationBuckets({ total: 3, highWatermark: 10000001,
    samples: [entry(1, 1), entry(2, 10000000), entry(3, 10000001)] }, 48);
  assert.deepEqual(buckets.map(bucket => bucket.position), [0, 50, 100]);
  assert.deepEqual(buckets.map(bucket => [bucket.start, bucket.end]), [[1, 1], [2, 2], [3, 3]]);
  assert.equal(ordinalAtPosition(-100, 100, 400, 100000), 1);
  assert.equal(ordinalAtPosition(1000, 100, 400, 100000), 100000);
  assert.equal(ordinalAtPosition(300, 100, 400, 100001), 50001);
});

test("limited tick capacity covers the entire overview without gaps and retains endpoints", () => {
  const overview = { total: 100000, highWatermark: 100000,
    samples: Array.from({ length: 48 }, (_, index) => entry(1 + Math.round(index * 99999 / 47))) };
  const buckets = navigationBuckets(overview, 12);
  assert.equal(buckets.length, 12);
  assert.equal(buckets[0].start, 1);
  assert.equal(buckets.at(-1).end, 100000);
  for (let index = 1; index < buckets.length; index++) assert.equal(buckets[index].start, buckets[index - 1].end + 1);
  assert.deepEqual(navigationBuckets({ total: 0, highWatermark: 0, samples: [] }, 48), []);
  assert.equal(navigationBuckets({ total: 1, highWatermark: 1, samples: [entry(1)] }, 48)[0].position, 50);
});
