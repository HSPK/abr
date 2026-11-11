import test from "node:test";
import assert from "node:assert/strict";
import { historyPath } from "../../web/src/features/timeline/history.ts";

test("empty scanned pages advance independent cursors without losing trimmed window history", () => {
  const timeline = { window: { oldest: 100, newest: 200 }, path: suffix => suffix, scope: () => "",
    historyBefore: { oldest: 100, cursor: 50 }, historyAfter: { newest: 200, cursor: 500 } };
  assert.match(historyPath.call(timeline, "older"), /before=50&/);
  assert.match(historyPath.call(timeline, "newer"), /after=500&/);
  timeline.window.oldest = 120; timeline.window.newest = 240;
  assert.match(historyPath.call(timeline, "older"), /before=120&/);
  assert.match(historyPath.call(timeline, "newer"), /after=240&/);
  assert.match(historyPath.call(timeline, null, 150), /after=149&/);
});
