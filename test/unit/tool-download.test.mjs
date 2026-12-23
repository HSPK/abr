import test from "node:test";
import assert from "node:assert/strict";
import { toolFieldFilename } from "../../web/src/domain/model.ts";

test("download filenames identify the call and field with a text extension", () => {
  for (const field of ["arguments", "output", "error"]) {
    assert.equal(toolFieldFilename("call_123-abc", field), `erga-call_123-abc-${field}.txt`);
  }
});

test("download filenames cannot contain paths, control characters or injected extensions", () => {
  for (const id of ["../../private/file", "C:\\temp\\report.html", "call:one\nnext", "\u4e2d\u6587/\u6587\u4ef6", ".hidden"]) {
    const name = toolFieldFilename(id, "output");
    assert.match(name, /^erga-[A-Za-z0-9_-]+-output\.txt$/);
    assert.equal(name.includes(".."), false);
    assert.equal(name.includes("/"), false);
    assert.equal(name.includes("\\"), false);
  }
  assert.equal(toolFieldFilename("a".repeat(256), "output"), `erga-${"a".repeat(64)}-output.txt`);
});

test("download filenames reject missing call identity and unsupported fields", () => {
  for (const id of [undefined, null, "", 1]) assert.throws(() => toolFieldFilename(id, "output"), TypeError);
  for (const field of [undefined, "", "../file", "output.html"]) assert.throws(() => toolFieldFilename("call", field), TypeError);
});
