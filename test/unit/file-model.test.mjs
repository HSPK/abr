import assert from "node:assert/strict";
import { test } from "node:test";
import { gitLineStatus } from "../../web/src/features/machines/file-model.ts";

test("Git markers preserve range endpoints, deletion anchors, gaps and legacy per-line replies", () => {
  const ranges = [
    { start: 1, end: 2, status: "modified" }, { start: 3, end: 3, status: "deleted" },
    { start: 5, end: 8, status: "added" },
  ];
  const legacy = ranges.flatMap(range => Array.from({ length: range.end - range.start + 1 }, (_, offset) => ({
    start: range.start + offset, end: range.start + offset, status: range.status,
  })));
  const expected = [undefined, "modified", "modified", "deleted", undefined, "added", "added", "added", "added", undefined];
  for (let line = 0; line < expected.length; line++) {
    assert.equal(gitLineStatus(ranges, line), expected[line]);
    assert.equal(gitLineStatus(legacy, line), expected[line]);
  }
  assert.equal(gitLineStatus([], 1), undefined);
});

test("bounded previews find distant Git changes without expanding their source ranges", () => {
  const ranges = [{ start: 100000, end: 1000000000, status: "added" }];
  for (const line of [100000, 100001, 1000000000]) assert.equal(gitLineStatus(ranges, line), "added");
  for (const line of [1, 99999, 1000000001]) assert.equal(gitLineStatus(ranges, line), undefined);
});
