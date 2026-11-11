import test from "node:test";
import assert from "node:assert/strict";
import { messageReadState } from "../../web/src/domain/model.ts";

const entry = (data, other = {}) => ({ event: { data }, ...other });

test("message reads distinguish loading and retryable failure from completed truncation", () => {
  const data = { contentTruncated: true, fullContentLength: 70000 };
  assert.deepEqual(messageReadState(entry(data), 2048), {
    state: "loading", message: "Loading full message\u2026", retry: false,
  });
  assert.deepEqual(messageReadState(entry(data, { detailError: "Read failed" }), 2048), {
    state: "error", message: "Read failed", retry: true,
  });
  assert.deepEqual(messageReadState(entry(data, { messageDetailLoaded: true }), 65536), {
    state: "truncated", message: `Message truncated. Loaded ${(65536).toLocaleString()} of ${(70000).toLocaleString()} characters.`, retry: false,
  });
});

test("source truncation has one permanent notice and invalid lengths do not invent totals", () => {
  for (const fullContentLength of [undefined, -1, 0, 100, 1.5, "70000", Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(messageReadState(entry({ truncated: true, fullContentLength }), 100), {
      state: "truncated", message: "Message truncated. Loaded 100 characters.", retry: false,
    });
  }
  assert.equal(messageReadState(entry({}), 100), null);
  assert.equal(messageReadState(entry({}, { messageDetailLoaded: true, detailError: "Old error" }), 100), null);
});
