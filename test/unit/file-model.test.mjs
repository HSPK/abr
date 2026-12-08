import assert from "node:assert/strict";
import { test } from "node:test";
import { gitLineStatus } from "../../web/src/features/machines/git-line-status.ts";
import { fileLanguage, fileLineCount, fileName, fileTreeStatus, relativeFilePath } from "../../web/src/features/machines/file-model.ts";

test("copyable paths use the remote folder's separators and preserve literal filenames", () => {
  for (const [root, path, relative, name] of [
    ["/", "/src/with\\slash.txt", "src/with\\slash.txt", "with\\slash.txt"],
    ["/home/code/", "/home/code/assets/file name.svg", "assets/file name.svg", "file name.svg"],
    ["C:\\", "C:\\src\\file.ts", "src\\file.ts", "file.ts"],
    ["\\\\host\\share", "\\\\host\\share\\src\\file.ts", "src\\file.ts", "file.ts"],
  ]) {
    assert.equal(fileName(path), name);
    assert.equal(relativeFilePath(root, path), relative);
  }
  assert.equal(relativeFilePath("/home/code", "/home/code-old/file.ts"), undefined);
  assert.equal(relativeFilePath("", "/home/file.ts"), undefined);
});

test("file metadata counts loaded lines and identifies source languages without treating binary files as text", () => {
  assert.equal(fileLineCount(""), 0);
  assert.equal(fileLineCount("one\ntwo\n"), 3);
  assert.equal(fileLineCount("one\r\ntwo\rthree"), 3);
  for (const [path, language] of [["src/index.tsx", "TypeScript"], ["C:\\code\\main.PY", "Python"], ["README.md", "Markdown"],
    ["Dockerfile", "Dockerfile"], ["Makefile", "Makefile"], ["notes.txt", "Plain text"]]) assert.equal(fileLanguage(path), language);
  assert.equal(fileLanguage("unknown", true), "Binary");
});

test("directories with only new files show U; other descendants win regardless of order", () => {
  for (const [root, sep] of [["/", "/"], ["C:\\repo\\", "\\"]]) {
    const path = name => root + name.replaceAll("/", sep);
    const entries = [
      { path: path("src/new/a.ts"), status: "?", untracked: true },
      { path: path("src/new/b.ts"), status: "A", staged: true },
      { path: path("src/old.js"), status: "D" },
      { path: path("conflict/both-added"), status: "A", conflicted: true },
    ];
    for (const order of [entries, [...entries].reverse()]) {
      const marks = fileTreeStatus(root, order);
      assert.equal(marks.get(path("src/new")), "U");
      assert.equal(marks.get(path("src")), "M");
      assert.equal(marks.get(path("src/new/b.ts")), "A");
      assert.equal(marks.get(path("conflict")), "M");
    }
  }
});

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
