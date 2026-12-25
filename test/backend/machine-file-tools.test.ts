import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { MachineWorkspace } from "../../dist/workspace/machine-workspace.js";
import { startServer } from "../../dist/server.js";

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "abr-file-tools-"));
  const workspace = await MachineWorkspace.create(root);
  context.after(async () => { workspace.close(); await rm(root, { recursive: true, force: true }); });
  return { root, workspace };
}
test("ripgrep searches text with correct Unicode columns, ignores, case and glob semantics", async context => {
  const { root, workspace } = await fixture(context);
  await writeFile(join(root, "notes.md"), "Header\n中文 Needle here\n");
  await writeFile(join(root, "code.ts"), "const needle = 1;\n");
  await writeFile(join(root, "ignored.txt"), "needle\n");
  await writeFile(join(root, ".gitignore"), "ignored.txt\n");
  await writeFile(join(root, ".hidden"), "needle\n");
  const reply = await workspace.run({ operation: "search", id: randomUUID(), query: "needle" });
  if (reply.operation !== "search") assert.fail("Expected search");
  assert.equal(reply.matches.length, 2);
  const unicode = reply.matches.find(match => match.path.endsWith("notes.md"))!;
  assert.equal(unicode.line, 2); assert.equal(unicode.column, 4);
  assert.equal(unicode.preview.slice(unicode.matchStart, unicode.matchEnd), "Needle");
  const cases = await workspace.run({ operation: "search", id: randomUUID(), query: "Needle", caseSensitive: true, glob: "*.md" });
  if (cases.operation !== "search") assert.fail("Expected search");
  assert.equal(cases.matches.length, 1);
  const regex = await workspace.run({ operation: "search", id: randomUUID(), query: "need.e", regex: true, glob: "*.ts" });
  if (regex.operation !== "search") assert.fail("Expected search");
  assert.equal(regex.matches.length, 1);
  await assert.rejects(workspace.run({ operation: "search", id: randomUUID(), query: "[", regex: true }), /regex|unclosed|pattern/i);
});
test("search, source windows and static previews work outside the default folder without expanding asset scope", async context => {
  const { root, workspace } = await fixture(context);
  const outside = await mkdtemp(join(tmpdir(), "abr-external-files-"));
  context.after(() => rm(outside, { recursive: true, force: true }));
  const project = join(outside, "project"), document = join(project, "report.html");
  await mkdir(project);
  await writeFile(document, "<h1>External preview</h1>\n<p>external-search-marker</p>\n");
  await writeFile(join(project, "style.css"), "h1{color:gray}");
  await writeFile(join(outside, "private.css"), "body{color:red}");
  await symlink(outside, join(root, "external-link"));
  const directory = await workspace.run({ operation: "directory", path: join(root, "external-link", "project"), offset: 0 });
  assert.ok(directory.operation === "directory");
  assert.equal(directory.path, await realpath(project));
  const search = await workspace.run({ operation: "search", id: randomUUID(), path: project, query: "external-search-marker" });
  assert.ok(search.operation === "search");
  assert.equal(search.matches.length, 1);
  assert.equal(search.matches[0]?.line, 2);
  const file = await workspace.run({ operation: "file-document", path: document });
  assert.ok(file.operation === "file-document");
  assert.match(file.content, /External preview/);
  const window = await workspace.run({ operation: "file-window", path: document, line: 2 });
  assert.ok(window.operation === "file-window");
  assert.match(window.content, /external-search-marker/);
  const asset = { operation: "asset" as const, root: project, base: document, url: "style.css" };
  const result = await workspace.run(asset);
  assert.ok(result.operation === "asset");
  assert.equal(Buffer.from(result.data, "base64").toString(), "h1{color:gray}");
  await assert.rejects(workspace.run({ ...asset, url: "../private.css" }), /outside the selected folder/);
  await symlink(join(outside, "private.css"), join(project, "escaped.css"));
  await assert.rejects(workspace.run({ ...asset, url: "escaped.css" }), /outside the selected folder/);
});
test("search cancellation and result limits remain bounded and allow the next search", async context => {
  const { root, workspace } = await fixture(context);
  await writeFile(join(root, "many.txt"), "needle\n".repeat(1000));
  const id = randomUUID();
  const pending = workspace.run({ operation: "search", id, query: "needle" });
  await workspace.run({ operation: "search-cancel", id });
  const cancelled = await pending;
  assert.equal(cancelled.operation, "search");
  if (cancelled.operation === "search") assert.equal(cancelled.cancelled, true);
  const limited = await workspace.run({ operation: "search", id: randomUUID(), query: "needle" });
  if (limited.operation !== "search") assert.fail("Expected search");
  assert.equal(limited.matches.length, 200); assert.equal(limited.truncated, true);
  await writeFile(join(root, "long.txt"), "x".repeat(90000) + "needle\n");
  const long = await workspace.run({ operation: "search", id: randomUUID(), query: "needle", glob: "long.txt" });
  if (long.operation !== "search") assert.fail("Expected search");
  assert.equal(long.matches.length, 0); assert.match(long.notice!, /omitted/);
  for (let index = 0; index < 4100; index++) await workspace.run({ operation: "search-cancel", id: randomUUID() });
  const next = await workspace.run({ operation: "search", id: randomUUID(), query: "absent", glob: "many.txt" });
  if (next.operation !== "search") assert.fail("Expected search");
  assert.equal(next.cancelled, false);
  assert.deepEqual(next.matches, []);
});
test("line windows include the exact requested line, including after long preceding lines", async context => {
  const { root, workspace } = await fixture(context);
  await writeFile(join(root, "large.txt"), "x".repeat(70000) + "\nneedle target\n" + "tail\n".repeat(100));
  const reply = await workspace.run({ operation: "file-window", path: "large.txt", line: 2 });
  if (reply.operation !== "file-window") assert.fail("Expected line window");
  assert.equal(reply.startLine, 2);
  assert.ok(reply.content.startsWith("needle target\n"));
  assert.ok(reply.truncated);
  const full = await workspace.run({ operation: "file-document", path: "large.txt" });
  if (full.operation !== "file-document") assert.fail("Expected document");
  assert.ok(full.content.length > 65536); assert.equal(full.truncated, false);
  await assert.rejects(workspace.run({ operation: "file-window", path: "large.txt", line: 10000 }), /line is outside/);
  await writeFile(join(root, "quoted.txt"), '"'.repeat(300000));
  const bounded = await workspace.run({ operation: "file-document", path: "quoted.txt" });
  if (bounded.operation !== "file-document") assert.fail("Expected document");
  assert.ok(bounded.truncated);
  assert.ok(bounded.content.length <= 262144);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded.content)) <= 480 * 1024);
});
test("metadata checks match the opened revision and detect same-size replacements", async context => {
  const { root, workspace } = await fixture(context);
  const path = join(root, "preview.txt");
  await writeFile(path, "old\n");
  const first = await workspace.run({ operation: "file-document", path, trackRevision: true });
  assert.ok(first.operation === "file-document" && first.revision);
  assert.deepEqual(await workspace.run({ operation: "file-stat", path }), { operation: "file-stat", path, revision: first.revision });
  await rm(path); await writeFile(path, "new\n");
  const next = await workspace.run({ operation: "file-window", path, line: 1, trackRevision: true });
  assert.ok(next.operation === "file-window" && next.revision && next.revision !== first.revision);
  const dir = await workspace.run({ operation: "directory", path: root, offset: 0, trackRevision: true });
  assert.ok(dir.operation === "directory" && dir.signature);
  assert.deepEqual(await workspace.run({ operation: "file-stat", path: root, directory: true }), { operation: "file-stat", path: root, revision: dir.signature });
});
test("static assets are scoped to the chosen folder and only permit bounded image, font and stylesheet files", async context => {
  const { root, workspace } = await fixture(context);
  await mkdir(join(root, "project", "reports"), { recursive: true });
  await writeFile(join(root, "project", "reports", "page.html"), "<h1>Preview</h1>");
  await writeFile(join(root, "project", "style.css"), "body{color:red}");
  await writeFile(join(root, "outside.css"), "body{color:blue}");
  await writeFile(join(root, "project", "app.js"), "window.example = true");
  const query = { operation: "asset" as const, root: join(root, "project"), base: join(root, "project", "reports", "page.html"), url: "../style.css" };
  const asset = await workspace.run(query);
  if (asset.operation !== "asset") assert.fail("Expected asset");
  assert.equal(asset.mime, "text/css");
  assert.equal(Buffer.from(asset.data, "base64").toString(), "body{color:red}");
  await assert.rejects(workspace.run({ ...query, url: "../../outside.css" }), /outside the selected folder/);
  await assert.rejects(workspace.run({ ...query, url: "https://example.invalid/style.css" }), /Remote preview assets/);
  await assert.rejects(workspace.run({ ...query, url: "../app.js" }), /not a static preview asset/);
  const interactive = { ...query, interactive: true as const };
  await writeFile(join(root, "project", "data.json"), "[1,2]");
  await writeFile(join(root, "project", ".private.json"), "{}");
  await symlink(join(root, "outside.css"), join(root, "project", "escaped.js"));
  for (const [url, mime] of [["../app.js", "text/javascript"], ["../data.json", "application/json"]] as const) {
    const result = await workspace.run({ ...interactive, url });
    assert.ok(result.operation === "asset" && result.mime === mime);
  }
  await assert.rejects(workspace.run({ ...interactive, url: "../.private.json" }), /Hidden preview asset/);
  await assert.rejects(workspace.run({ ...interactive, url: "../escaped.js" }), /outside the selected folder/);
  await assert.rejects(workspace.run({ ...interactive, url: "page.html" }), /Unsupported interactive preview asset/);
});
test("new file tools are negotiated without sending unsupported operations to a v2 daemon", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-v2-files-")), token = "v2-file-tools-test-token-only-not-a-secret";
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home: root });
  const address = service.server.address(); assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`, machineId = randomUUID();
  const socket = new WebSocket(`${origin.replace("http:", "ws:")}/bridge/daemon`, { headers: { authorization: `Bearer ${token}` } });
  context.after(async () => { socket.terminate(); await service.close(); await rm(root, { recursive: true, force: true }); });
  await once(socket, "open");
  const messages: { type: string }[] = [];
  socket.on("message", data => messages.push(JSON.parse(data.toString())));
  socket.send(JSON.stringify({ type: "snapshot", machineId, sessions: [], workspace: true, workspaceVersion: 2 }));
  const registered = once(socket, "message"); socket.send(JSON.stringify({ type: "heartbeat" })); await registered;
  const post = (body: object) => fetch(`${origin}/api/machines/${machineId}/workspace`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const capabilities = await post({ operation: "file-capabilities" });
  assert.equal(capabilities.status, 200);
  assert.equal((await capabilities.json() as { search: boolean }).search, false);
  assert.equal((await post({ operation: "search", id: randomUUID(), query: "needle" })).status, 409);
  assert.equal((await post({ operation: "git-diff", cwd: root, path: join(root, "file.txt") })).status, 409);
  assert.equal((await post({ operation: "file-stat", path: root })).status, 409);
  assert.equal((await post({
    operation: "file-upload-chunk", id: randomUUID(), directory: root, relativePath: "a.txt", offset: 0, size: 1,
    data: Buffer.from("a").toString("base64"), final: true,
  })).status, 409);
  assert.equal((await post({ operation: "file-upload-abort", id: randomUUID() })).status, 409);
  assert.equal((await post({ operation: "file-mkdir", directory: root, name: "created" })).status, 409);
  assert.equal(messages.some(message => message.type === "machine-workspace-request"), false);
  assert.equal(socket.readyState, WebSocket.OPEN);
});

test("chunked file uploads commit atomically, create nested directories, handle conflicts and clean up aborts", async context => {
  const { root, workspace } = await fixture(context);
  const realRoot = await realpath(root);
  const capabilities = await workspace.run({ operation: "file-capabilities" });
  assert.ok(capabilities.operation === "file-capabilities" && capabilities.fileUploads === true);

  const multiId = randomUUID();
  const part1 = await workspace.run({
    operation: "file-upload-chunk", id: multiId, directory: root, relativePath: "multi.bin",
    offset: 0, size: 10, data: Buffer.from("hello").toString("base64"), final: false,
  });
  assert.deepEqual(part1, {
    operation: "file-upload-chunk", id: multiId, path: join(realRoot, "multi.bin"), written: 5, completed: false, size: 10,
  });
  const part2 = await workspace.run({
    operation: "file-upload-chunk", id: multiId, directory: root, relativePath: "multi.bin",
    offset: 5, size: 10, data: Buffer.from("world").toString("base64"), final: true,
  });
  assert.ok(part2.operation === "file-upload-chunk" && part2.completed === true && part2.written === 10);
  assert.equal(part2.path, join(realRoot, "multi.bin"));
  assert.equal(await readFile(join(root, "multi.bin"), "utf8"), "helloworld");

  const emptyId = randomUUID();
  const empty = await workspace.run({
    operation: "file-upload-chunk", id: emptyId, directory: root, relativePath: "empty.txt",
    offset: 0, size: 0, data: "", final: true,
  });
  assert.ok(empty.operation === "file-upload-chunk" && empty.completed === true && empty.written === 0);
  assert.equal(await readFile(join(root, "empty.txt"), "utf8"), "");

  const nestedId = randomUUID();
  const nested = await workspace.run({
    operation: "file-upload-chunk", id: nestedId, directory: root, relativePath: "nested/sub/item.txt",
    offset: 0, size: 4, data: Buffer.from("deep").toString("base64"), final: true,
  });
  assert.ok(nested.operation === "file-upload-chunk" && nested.completed === true);
  assert.equal(await readFile(join(root, "nested", "sub", "item.txt"), "utf8"), "deep");

  await assert.rejects(workspace.run({
    operation: "file-upload-chunk", id: randomUUID(), directory: root, relativePath: "multi.bin",
    offset: 0, size: 3, data: Buffer.from("new").toString("base64"), final: true,
  }), /already exists/i);
  assert.equal(await readFile(join(root, "multi.bin"), "utf8"), "helloworld");

  const replaced = await workspace.run({
    operation: "file-upload-chunk", id: randomUUID(), directory: root, relativePath: "multi.bin",
    offset: 0, size: 3, data: Buffer.from("new").toString("base64"), final: true, overwrite: true,
  });
  assert.ok(replaced.operation === "file-upload-chunk" && replaced.completed === true);
  assert.equal(await readFile(join(root, "multi.bin"), "utf8"), "new");

  const abortId = randomUUID();
  await workspace.run({
    operation: "file-upload-chunk", id: abortId, directory: root, relativePath: "aborted.txt",
    offset: 0, size: 8, data: Buffer.from("part").toString("base64"), final: false,
  });
  const aborted = await workspace.run({ operation: "file-upload-abort", id: abortId });
  assert.deepEqual(aborted, { operation: "file-upload-abort", id: abortId });
  assert.equal((await readdir(root)).some(name => name.startsWith(".abr-upload-")), false);

  for (const invalid of ["../escape.txt", "nested/../../escape.txt", "bad\\name.txt", ".", ""]) {
    await assert.rejects(workspace.run({
      operation: "file-upload-chunk", id: randomUUID(), directory: root, relativePath: invalid,
      offset: 0, size: 1, data: Buffer.from("x").toString("base64"), final: true,
    }), /invalid|relative|upload path/i);
  }

  const outside = await mkdtemp(join(tmpdir(), "abr-upload-outside-"));
  context.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(root, "escape-link"));
  await assert.rejects(workspace.run({
    operation: "file-upload-chunk", id: randomUUID(), directory: root, relativePath: "escape-link/pwn.txt",
    offset: 0, size: 1, data: Buffer.from("x").toString("base64"), final: true,
  }), /outside|symbolic link/i);

  const created = await workspace.run({ operation: "file-mkdir", directory: root, name: "brand-new" });
  assert.deepEqual(created, { operation: "file-mkdir", path: join(realRoot, "brand-new") });
  const nestedDir = await workspace.run({ operation: "file-mkdir", directory: root, name: "brand-new/sub/leaf" });
  assert.deepEqual(nestedDir, { operation: "file-mkdir", path: join(realRoot, "brand-new", "sub", "leaf") });
  await assert.rejects(workspace.run({ operation: "file-mkdir", directory: root, name: "brand-new" }), /already exists/i);
  await assert.rejects(workspace.run({ operation: "file-mkdir", directory: root, name: "../escape-dir" }), /invalid/i);
  await assert.rejects(workspace.run({ operation: "file-mkdir", directory: root, name: "escape-link/pwn-dir" }), /outside|symbolic link/i);
});
