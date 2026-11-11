import test from "node:test";
import assert from "node:assert/strict";
import { formatDuration, outputRate } from "../../web/src/shared/format.ts";

test("usage reports request duration and total-request average output rate without invented values", () => {
  assert.equal(formatDuration(2500), "2.5 s");
  assert.equal(outputRate(100, 2500), "40.0 token/s");
  assert.equal(outputRate(0, 2500), "0.0 token/s");
  for (const duration of [undefined, 0, -1, Infinity, NaN]) assert.equal(outputRate(100, duration), "");
  assert.equal(outputRate(undefined, 2500), "");
  assert.equal(formatDuration(undefined), "");
  assert.equal(formatDuration(-1), "");
});
