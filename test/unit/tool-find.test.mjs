import test from "node:test";
import assert from "node:assert/strict";
import { findLiteralMatches } from "../../web/src/domain/model.ts";

test("field find treats regex syntax as literal text and ignores case", () => {
  assert.deepEqual(findLiteralMatches("a+b A+B aab", "a+b"), [
    { start: 0, end: 3 }, { start: 4, end: 7 },
  ]);
  for (const query of ["[42]", "(a)", "a.b", "$1", "x*", "x?", "\\path", "a|b", "^end$"]) {
    assert.deepEqual(findLiteralMatches(`prefix ${query} suffix`, query), [{ start: 7, end: 7 + query.length }]);
  }
});

test("field find retains original offsets through Unicode case folding and surrogate pairs", () => {
  assert.deepEqual(findLiteralMatches("\u0130 K \u212a k", "k"), [
    { start: 2, end: 3 }, { start: 4, end: 5 }, { start: 6, end: 7 },
  ]);
  assert.deepEqual(findLiteralMatches("\ud83d\ude80 Error \ud83d\ude80 error", "ERROR"), [
    { start: 3, end: 8 }, { start: 12, end: 17 },
  ]);
});

test("field find preserves spaces and counts non-overlapping matches", () => {
  assert.deepEqual(findLiteralMatches("  x  x", "  "), [
    { start: 0, end: 2 }, { start: 3, end: 5 },
  ]);
  assert.deepEqual(findLiteralMatches("aaaaa", "aa"), [
    { start: 0, end: 2 }, { start: 2, end: 4 },
  ]);
  assert.deepEqual(findLiteralMatches("anything", ""), []);
  assert.deepEqual(findLiteralMatches("", "anything"), []);
  assert.deepEqual(findLiteralMatches("recorded data", "missing"), []);
});

test("field find counts every match within a maximum-size recorded field", () => {
  const matches = findLiteralMatches("a".repeat(16384), "a");
  assert.equal(matches.length, 16384);
  assert.deepEqual(matches[0], { start: 0, end: 1 });
  assert.deepEqual(matches.at(-1), { start: 16383, end: 16384 });
});
