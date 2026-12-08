import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink, rename } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { localFileReference, FILE_SERVE_CHUNK_BYTES } from "../../dist/protocol/local-report-protocol.js";
import { MachineFiles } from "../../dist/workspace/machine-files.js";
import { openFileDownload } from "../../dist/workspace/file-download.js";
import { startServer } from "../../dist/server.js";

test("local links preserve query and fragment without accepting executable or network schemes", () => {
  assert.deepEqual(localFileReference("file:///tmp/test%20file.html?q=one#chart"), { path: "/tmp/test file.html", search: "?q=one", fragment: "chart" });
  assert.deepEqual(localFileReference("./report.html?q=one#chart"), { path: "./report.html", search: "?q=one", fragment: "chart" });
  assert.deepEqual(localFileReference("file:///C:/reports/a.html"), { path: "C:/reports/a.html", fragment: "" });
  for (const href of ["https://example.com/a.html", "http://localhost:8000/a.html", "javascript:alert(1)", "data:text/html,x",
    "file://elsewhere/share/report.html", "//other/report.html", "\\\\server\\report.html", "#anchor", "%00.html", "file:///tmp/%00.html", "%bad.html"]) {
    assert.equal(localFileReference(href), null, href);
  }
});
test("file serving reads bounded binary chunks with no file-size cap and rejects file replacement and directory escape", async t => {
  const root = await mkdtemp(join(tmpdir(), "abr-file-chunks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, "reports"); await mkdir(folder);
  const file = join(folder, "large.bin"), bytes = Buffer.alloc(3 * 1024 * 1024, 137);
  await writeFile(file, bytes);
  const files = new MachineFiles(root);
  const first = await files.serve({ operation: "file-serve", cwd: folder, path: "large.bin", offset: 0, length: FILE_SERVE_CHUNK_BYTES });
  assert.equal(first.size, bytes.length); assert.equal(Buffer.from(first.data, "base64").length, FILE_SERVE_CHUNK_BYTES);
  const reads: [number, number][] = [];
  const stream = await openFileDownload(query => {
    reads.push([query.offset, query.length]);
    return files.serve(query);
  }, { operation: "file-serve", cwd: folder, root: folder, path: file, offset: 0, length: 0, revision: first.revision });
  const offset = bytes.length - FILE_SERVE_CHUNK_BYTES - 27;
  const chunks = [];
  for await (const chunk of stream.chunks(offset, bytes.length - 8)) chunks.push(chunk);
  assert.deepEqual(reads, [[0, 0], [offset, FILE_SERVE_CHUNK_BYTES], [offset + FILE_SERVE_CHUNK_BYTES, 19]]);
  assert.deepEqual(Buffer.concat(chunks), bytes.subarray(offset, bytes.length - 8));
  const last = await files.serve({ operation: "file-serve", cwd: folder, root: folder, path: "large.bin",
    offset: bytes.length - 19, length: FILE_SERVE_CHUNK_BYTES, revision: first.revision });
  assert.equal(Buffer.from(last.data, "base64").length, 19);
  await writeFile(file, Buffer.from("changed"));
  await assert.rejects(files.serve({ operation: "file-serve", cwd: folder, path: file, offset: 0, length: 10, revision: first.revision }), /changed/);
  await writeFile(join(root, "outside.txt"), "outside"); await symlink(join(root, "outside.txt"), join(folder, "escape.txt"));
  for (const path of ["../outside.txt", "escape.txt"]) {
    await assert.rejects(files.serve({ operation: "file-serve", cwd: folder, root: folder, path, offset: 0, length: 10 }), /outside/);
  }
  await rename(folder, join(root, "old-reports")); await symlink(root, folder);
  await assert.rejects(files.serve({ operation: "file-serve", cwd: folder, root: folder, path: "outside.txt", offset: 0, length: 10 }), /directory changed/);
});
test("the removed local report endpoint does not redirect or dispatch file reads", async t => {
  const root = await mkdtemp(join(tmpdir(), "abr-no-file-server-")), token = "e".repeat(64);
  let calls = 0;
  const server = await startServer({ home: root, token, host: "127.0.0.1", port: 0,
    workspaceCall: async () => { calls++; throw new Error("Unexpected workspace call"); } });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const address = server.server.address(); assert.ok(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/local-report?href=file:///tmp/report.html`, {
    headers: { authorization: `Bearer ${token}` }, redirect: "manual",
  });
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("location"), null);
  assert.equal(calls, 0);
});
