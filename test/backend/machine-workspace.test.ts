import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, writeFile, rm, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import WebSocket from "ws";
import { MachineWorkspace } from "../../dist/workspace/machine-workspace.js";
import { MachineFileSearch } from "../../dist/workspace/machine-file-search.js";
import { startDaemon } from "../../dist/daemon.js";
import { startServer } from "../../dist/server.js";
import type { WorkspaceQuery, WorkspaceReply } from "../../dist/protocol/machine-workspace-protocol.js";
import type { TerminalEvent, TerminalSink } from "../../dist/protocol/machine-terminal-protocol.js";

const exec = promisify(execFile);

test("machine workspace reports bounded Git status for a session repository", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-git-status-"));
  const workspace = await MachineWorkspace.create(root);
  context.after(async () => { workspace.close(); await rm(root, { recursive: true, force: true }); });
  await exec("git", ["init", "-q", root]);
  await exec("git", ["-C", root, "config", "user.email", "abr@example.invalid"]);
  await exec("git", ["-C", root, "config", "user.name", "abr test"]);
  await writeFile(join(root, "tracked.txt"), "before\n");
  await exec("git", ["-C", root, "add", "tracked.txt"]);
  await exec("git", ["-C", root, "commit", "-qm", "initial"]);
  await writeFile(join(root, "tracked.txt"), "after\n");
  await writeFile(join(root, "new.txt"), "new\n");
  const reply = await workspace.run({ operation: "git-status", path: root });
  assert.equal(reply.operation, "git-status");
  if (reply.operation !== "git-status") return;
  assert.equal(reply.root, await realpath(root));
  assert.deepEqual(reply.entries.map(entry => [entry.path.slice(reply.root.length + 1), entry.status, entry.untracked]).sort(), [
    ["new.txt", "?", true],
    ["tracked.txt", "M", false],
  ]);
});

test("machine workspace reports staged and unstaged Git line ranges", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-git-lines-"));
  const workspace = await MachineWorkspace.create(root);
  context.after(async () => { workspace.close(); await rm(root, { recursive: true, force: true }); });
  await exec("git", ["init", "-q", root]);
  await exec("git", ["-C", root, "config", "user.email", "abr@example.invalid"]);
  await exec("git", ["-C", root, "config", "user.name", "abr test"]);
  const path = join(root, "tracked.txt");
  await writeFile(path, "one\ntwo\nthree\nfour\n");
  await exec("git", ["-C", root, "add", "tracked.txt"]);
  await exec("git", ["-C", root, "commit", "-qm", "initial"]);
  await writeFile(path, "one staged\ntwo\nthree\nfour\nadded\n");
  await exec("git", ["-C", root, "add", "tracked.txt"]);
  await writeFile(path, "one staged\ntwo\nfour\nadded\nunstaged\n");
  const reply = await workspace.run({ operation: "git-lines", cwd: root, path });
  assert.equal(reply.operation, "git-lines");
  if (reply.operation !== "git-lines") return;
  assert.equal(reply.path, await realpath(path));
  assert.deepEqual(reply.lines, [
    { start: 1, end: 1, status: "modified" },
    { start: 2, end: 2, status: "deleted" },
    { start: 4, end: 5, status: "added" },
  ]);
  const diff = await workspace.run({ operation: "git-diff", cwd: root, path });
  assert.ok(diff.operation === "git-diff");
  assert.match(diff.content, /^-one$/m);
  assert.match(diff.content, /^\+one staged$/m);
  assert.match(diff.content, /^-three$/m);
  assert.match(diff.content, /^\+unstaged$/m);
  assert.equal(diff.truncated, false);
  await writeFile(path, "one\ntwo\nthree\nfour\n");
  const unchanged = await workspace.run({ operation: "git-diff", cwd: root, path });
  assert.ok(unchanged.operation === "git-diff");
  assert.equal(unchanged.content, "");
  await rm(path);
  const deleted = await workspace.run({ operation: "git-diff", cwd: root, path });
  assert.ok(deleted.operation === "git-diff");
  assert.match(deleted.content, /deleted file mode/);
  await assert.rejects(workspace.run({ operation: "git-diff", cwd: root, path: join(root, "..", "outside.txt") }), /outside.*Git repository/);
});

test("machine workspace git-diff shows untracked file content while keeping ignored files empty", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-git-untracked-"));
  const workspace = await MachineWorkspace.create(root);
  context.after(async () => { workspace.close(); await rm(root, { recursive: true, force: true }); });
  await exec("git", ["init", "-q", root]);
  await exec("git", ["-C", root, "config", "user.email", "abr@example.invalid"]);
  await exec("git", ["-C", root, "config", "user.name", "abr test"]);

  // Unborn repository (no HEAD commit yet) still renders untracked file diff.
  const firstPath = join(root, "unborn.txt");
  await writeFile(firstPath, "first line\nsecond line\n");
  const unbornDiff = await workspace.run({ operation: "git-diff", cwd: root, path: firstPath });
  assert.ok(unbornDiff.operation === "git-diff");
  assert.match(unbornDiff.content, /new file mode/);
  assert.match(unbornDiff.content, /^\+first line$/m);
  assert.match(unbornDiff.content, /^\+second line$/m);
  assert.equal(unbornDiff.truncated, false);

  await writeFile(join(root, ".gitignore"), "ignored.log\n");
  await exec("git", ["-C", root, "add", "unborn.txt", ".gitignore"]);
  await exec("git", ["-C", root, "commit", "-qm", "initial"]);

  await mkdir(join(root, "nested"), { recursive: true });
  const nestedPath = join(root, "nested", "new [1].ts");
  await writeFile(nestedPath, "export const added = true;\n");
  const nestedDiff = await workspace.run({ operation: "git-diff", cwd: root, path: nestedPath });
  assert.ok(nestedDiff.operation === "git-diff");
  assert.match(nestedDiff.content, /new file mode/);
  assert.match(nestedDiff.content, /^\+export const added = true;$/m);
  assert.equal(nestedDiff.truncated, false);

  const ignoredPath = join(root, "ignored.log");
  await writeFile(ignoredPath, "do not diff\n");
  const ignoredDiff = await workspace.run({ operation: "git-diff", cwd: root, path: ignoredPath });
  assert.ok(ignoredDiff.operation === "git-diff");
  assert.equal(ignoredDiff.content, "");

  const bigPath = join(root, "big-untracked.txt");
  await writeFile(bigPath, "added line\n".repeat(20000));
  const bigDiff = await workspace.run({ operation: "git-diff", cwd: root, path: bigPath });
  assert.ok(bigDiff.operation === "git-diff");
  assert.equal(bigDiff.truncated, true);
  assert.ok(bigDiff.content.length <= 131072);
});

test("machine workspace keeps large Git changes as compact line ranges", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-git-compact-"));
  const workspace = await MachineWorkspace.create(root);
  context.after(async () => { workspace.close(); await rm(root, { recursive: true, force: true }); });
  await exec("git", ["init", "-q", root]);
  await exec("git", ["-C", root, "config", "user.email", "abr@example.invalid"]);
  await exec("git", ["-C", root, "config", "user.name", "abr test"]);
  const path = join(root, "tracked.txt"), count = 20000;
  await writeFile(path, "before\n".repeat(count));
  await exec("git", ["-C", root, "add", "tracked.txt"]);
  await exec("git", ["-C", root, "commit", "-qm", "initial"]);
  await writeFile(path, "after\n".repeat(count));
  const reply = await workspace.run({ operation: "git-lines", cwd: root, path });
  assert.ok(reply.operation === "git-lines");
  assert.deepEqual(reply.lines, [{ start: 1, end: count, status: "modified" }]);
  const diff = await workspace.run({ operation: "git-diff", cwd: root, path });
  assert.ok(diff.operation === "git-diff");
  assert.equal(diff.truncated, true);
  assert.ok(diff.content.length <= 131072);
  assert.ok(Buffer.byteLength(JSON.stringify(diff)) < 512 * 1024);
});

test("machine browsing is read-only and bounded but not restricted to its default directory", async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-workspace-"));
  const root = join(home, "root");
  await mkdir(root);
  const workspace = await MachineWorkspace.create(root);
  context.after(async () => { workspace.close(); await rm(home, { recursive: true, force: true }); });
  await mkdir(join(root, "folder"));
  await writeFile(join(root, "note.txt"), "plain <script>not executable</script>");
  await writeFile(join(root, "large.txt"), "x".repeat(70000));
  await writeFile(join(root, "binary"), Buffer.from([1, 0, 3]));
  await writeFile(join(home, "outside.txt"), "outside the browsing root");
  await symlink(join(home, "outside.txt"), join(root, "outside-link"));
  const directory = await workspace.run({ operation: "directory", offset: 0 });
  assert.equal(directory.operation, "directory");
  if (directory.operation !== "directory") return;
  assert.equal(directory.path, root);
  assert.equal(directory.parent, dirname(workspace.root));
  assert.equal(directory.entries[0]?.kind, "directory");
  assert.equal(directory.entries.find(item => item.name === "outside-link")?.kind, "link");
  const file = await workspace.run({ operation: "file", path: "note.txt" });
  assert.equal(file.operation, "file");
  if (file.operation === "file") assert.equal(file.content, "plain <script>not executable</script>");
  const large = await workspace.run({ operation: "file", path: "large.txt" });
  if (large.operation !== "file") assert.fail("Expected file");
  assert.equal(large.content.length, 65536); assert.equal(large.truncated, true);
  const binary = await workspace.run({ operation: "file", path: "binary" });
  if (binary.operation !== "file") assert.fail("Expected file");
  assert.equal(binary.binary, true); assert.equal(binary.content, "");
  for (const path of ["../outside.txt", "outside-link", join(home, "outside.txt")]) {
    const outside = await workspace.run({ operation: "file", path });
    assert.ok(outside.operation === "file");
    assert.equal(outside.content, "outside the browsing root");
    assert.equal(outside.path, await realpath(join(home, "outside.txt")));
  }
  const parent = await workspace.run({ operation: "directory", path: "..", offset: 0 });
  assert.ok(parent.operation === "directory");
  assert.equal(parent.path, await realpath(home));
  assert.ok(parent.entries.some(entry => entry.name === "outside.txt"));
  const filesystem = await workspace.run({ operation: "directory", path: parse(workspace.root).root, offset: 0 });
  assert.ok(filesystem.operation === "directory");
  assert.equal(filesystem.parent, null);
  const backHome = await workspace.run({ operation: "directory", offset: 0 });
  assert.ok(backHome.operation === "directory");
  assert.equal(backHome.path, workspace.root);
  await assert.rejects(workspace.run({ operation: "terminal-open", id: randomUUID(), cwd: home, cols: 80, rows: 24 }), /outside.*configured workspace/);
  await assert.rejects(workspace.run({ operation: "file", path: "folder" }), /regular files/);
  await assert.rejects(workspace.run({ operation: "directory", offset: 0, revision: "old" }), /Directory listing changed/);
});

test("unrestricted browsing still reports filesystem permission failures and inaccessible paths", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-file-permissions-")), root = join(home, "default");
  const blocked = join(home, "blocked"), secret = join(home, "private.txt");
  await mkdir(root); await mkdir(blocked); await writeFile(secret, "Not readable");
  const workspace = await MachineWorkspace.create(root);
  context.after(async () => {
    workspace.close(); await chmod(blocked, 0o700); await chmod(secret, 0o600); await rm(home, { recursive: true, force: true });
  });
  await chmod(blocked, 0); await chmod(secret, 0);
  const denied = (error: unknown) => error instanceof Error && "status" in error && error.status === 403 && /cannot access/.test(error.message);
  await assert.rejects(workspace.run({ operation: "directory", path: blocked, offset: 0 }), denied);
  await assert.rejects(workspace.run({ operation: "file", path: secret }), denied);
  await assert.rejects(workspace.run({ operation: "directory", path: join(home, "missing"), offset: 0 }),
    error => error instanceof Error && "status" in error && error.status === 404);
});

test("PTY streams restore screen snapshots, resize, exit, and never repeat acknowledged input", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-pty-"));
  const workspace = await MachineWorkspace.create(root);
  context.after(async () => { workspace.close(); await rm(root, { recursive: true, force: true }); });
  const id = randomUUID();
  const open = { operation: "terminal-open" as const, id, cols: 80, rows: 24 };
  assert.deepEqual(await workspace.run(open), await workspace.run(open));
  let channel = randomUUID(), events: TerminalEvent[] = [], output = "";
  const sink: TerminalSink = event => {
    events.push(event);
    if (event.type === "data") {
      output += event.data;
      const current = channel;
      queueMicrotask(() => workspace.handleTerminal(current, { type: "ack", cursor: event.cursor }, sink));
    }
    return true;
  };
  const until = async (condition: () => boolean) => {
    for (let count = 0; count < 250 && !condition(); count++) await delay(20);
    assert.ok(condition(), JSON.stringify(events.slice(-3)));
  };
  workspace.handleTerminal(channel, { type: "attach", terminalId: id, cols: 80, rows: 24 }, sink);
  await until(() => events.some(event => event.type === "ready"));
  const input = { type: "input" as const, sequence: 1, data: "printf '\\nabr-pty-%s\\n' verified\n" };
  workspace.handleTerminal(channel, input, sink);
  workspace.handleTerminal(channel, input, sink);
  await until(() => output.includes("abr-pty-verified"));
  assert.equal(output.split("abr-pty-verified").length, 2);
  workspace.handleTerminal(channel, { type: "input", sequence: 2, data: "node -e 'process.stdout.write(\"x\".repeat(300000)+\"\\nend-of-output\\n\")'\n" }, sink);
  await until(() => output.includes("\r\nend-of-output"));
  workspace.handleTerminal(channel, { type: "detach" }, sink);
  channel = randomUUID(); events = []; output = "";
  workspace.handleTerminal(channel, { type: "attach", terminalId: id, cols: 80, rows: 24 }, sink);
  await until(() => events.some(event => event.type === "ready"));
  assert.equal(events[0]?.type, "reset");
  assert.match(output, /end-of-output/);
  assert.ok(output.length < 65536, "restore a bounded screen instead of replaying the entire raw output history");
  workspace.handleTerminal(channel, { type: "resize", cols: 120, rows: 30 }, sink);
  workspace.handleTerminal(channel, { type: "input", sequence: 3, data: "exit\n" }, sink);
  await until(() => events.some(event => event.type === "exit"));
  await workspace.run({ operation: "terminal-close", id });
  await workspace.run({ operation: "terminal-close", id });
  await assert.rejects(workspace.run(open), /already used/);
  const cancelled = randomUUID();
  await workspace.run({ operation: "terminal-close", id: cancelled });
  await assert.rejects(workspace.run({ ...open, id: cancelled }), /already used/);
});

test("file sorting and filtering cover the whole directory before stable pagination", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-file-index-"));
  const workspace = await MachineWorkspace.create(root);
  context.after(async () => { workspace.close(); await rm(root, { recursive: true, force: true }); });
  await Promise.all(Array.from({ length: 205 }, (_, i) => writeFile(join(root, `file-${205 - i}.txt`), "x".repeat(i + 1))));
  await writeFile(join(root, ".hidden"), "hidden");
  const first = await workspace.run({ operation: "directory", offset: 0, sort: "name", order: "asc" });
  if (first.operation !== "directory") assert.fail("Expected directory");
  assert.equal(first.total, 205); assert.equal(first.entries.length, 200);
  assert.equal(first.entries[0]?.name, "file-1.txt");
  assert.equal(first.entries.at(-1)?.name, "file-200.txt");
  const next = await workspace.run({ operation: "directory", offset: 200, revision: first.revision });
  if (next.operation !== "directory") assert.fail("Expected directory");
  assert.equal(next.entries[0]?.name, "file-201.txt"); assert.equal(next.nextOffset, null);
  const sizes = await workspace.run({ operation: "directory", offset: 0, sort: "size", order: "asc" });
  if (sizes.operation !== "directory") assert.fail("Expected directory");
  assert.equal(sizes.entries[0]?.name, "file-205.txt");
  assert.ok(sizes.entries.every((entry, index) => !index || entry.size! >= sizes.entries[index - 1]!.size!));
  const descending = await workspace.run({ operation: "directory", offset: 0, sort: "name", order: "desc" });
  assert.ok(descending.operation === "directory");
  assert.equal(descending.entries[0]?.name, "file-205.txt");
  const restored = await workspace.run({ operation: "directory", offset: 200, revision: first.revision });
  assert.ok(restored.operation === "directory");
  assert.deepEqual(restored.entries, next.entries);
  assert.equal(first.entries[0]?.name, "file-1.txt", "later sorts must not reorder returned pages");
  const filtered = await workspace.run({ operation: "directory", offset: 0, q: "FILE-20" });
  if (filtered.operation !== "directory") assert.fail("Expected directory");
  assert.equal(filtered.total, 7);
  const hidden = await workspace.run({ operation: "directory", offset: 0, hidden: true, q: ".hidden" });
  if (hidden.operation !== "directory") assert.fail("Expected directory");
  assert.equal(hidden.total, 1);
  await workspace.run({ operation: "directory", offset: 0, refresh: true });
  await assert.rejects(workspace.run({ operation: "directory", offset: 200, revision: first.revision }), /listing changed/);
});

test("file search keeps one owner through cancellation, receipt eviction and shutdown", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-search-owner-"));
  const query = { operation: "search" as const, id: randomUUID(), query: "needle" };
  let release!: (path: string) => void;
  const pending = new Promise<string>(resolve => { release = resolve; });
  const search = new MachineFileSearch(() => pending);
  context.after(async () => { search.close(); await rm(root, { recursive: true, force: true }); });
  const running = search.run(query);
  await assert.rejects(search.run({ ...query, id: randomUUID() }), /Another file search/);
  for (let index = 0; index < 4100; index++) search.cancel(randomUUID());
  await assert.rejects(search.run(query), /already used/);
  search.cancel(query.id);
  release(root);
  assert.equal((await running).cancelled, true);
  const cancelled = randomUUID();
  search.cancel(cancelled);
  assert.equal((await search.run({ ...query, id: cancelled })).cancelled, true);
  const closing = search.run({ ...query, id: randomUUID() });
  search.close();
  assert.equal((await closing).cancelled, true);
  await assert.rejects(search.run({ ...query, id: randomUUID() }), /stopping/);
});

test("file search releases failed owners and preserves bounded UTF-8 results", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-search-output-"));
  const search = new MachineFileSearch(async path => path ?? root);
  context.after(async () => { search.close(); await rm(root, { recursive: true, force: true }); });
  const query = { operation: "search" as const, id: randomUUID(), query: "needle" };
  await assert.rejects(search.run({ ...query, path: join(root, "missing") }), /ENOENT/);
  await writeFile(join(root, "unicode.txt"), "\u4e2d\u6587 needle \u00e9\n".repeat(240));
  const result = await search.run({ ...query, id: randomUUID() });
  assert.equal(result.cancelled, false);
  assert.equal(result.truncated, true);
  assert.equal(result.matches.length, 200);
  assert.deepEqual(result.matches[0], {
    path: join(root, "unicode.txt"), line: 1, column: 4, preview: "\u4e2d\u6587 needle \u00e9", matchStart: 3, matchEnd: 9,
  });
  await writeFile(join(root, "unicode.txt"), `${"x".repeat(140000)}needle\nneedle after oversized record\n`);
  const next = await search.run({ ...query, id: randomUUID() });
  assert.equal(next.truncated, false);
  assert.match(next.notice!, /Very long matching lines/);
  assert.equal(next.matches.length, 1);
  assert.equal(next.matches[0]?.line, 2);
  assert.equal(next.matches[0]?.preview, "needle after oversized record");
});

test("authenticated machine requests route to the owning daemon, not Copilot sessions", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-machine-rpc-"));
  const token = "machine-workspace-test-credential-only-0000";
  const machineId = randomUUID();
  const server = await startServer({ host: "127.0.0.1", port: 0, token, home: join(root, "server") });
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home: join(root, "daemon"), machineId,
    workspaceRoot: root, upstream: { url, token } });
  context.after(async () => { await daemon.close(); await server.close(); await rm(root, { recursive: true, force: true }); });
  for (let count = 0; count < 100 && !server.store.machines().some(machine => machine.connected); count++) await delay(20);
  context.mock.method(server.store, "machines", () => assert.fail("Single-machine requests must not enumerate the inventory"));
  const endpoint = `${url}/api/machines/${machineId}/workspace`;
  const unauthorized = await fetch(endpoint, { method: "POST", headers: { origin: url }, body: JSON.stringify({ operation: "info" }) });
  assert.equal(unauthorized.status, 401);
  const request = async (query: WorkspaceQuery): Promise<WorkspaceReply> => {
    const response = await fetch(endpoint, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(query) });
    assert.equal(response.status, 200);
    return await response.json() as WorkspaceReply;
  };
  const info = await request({ operation: "info" });
  assert.equal(info.operation, "info");
  if (info.operation === "info") assert.equal(info.root, root);
  const previous = process.env;
  try {
    process.env = { ...previous, PATH: root, COPILOT_HOME: join(root, "copilot"), COPILOT_PROVIDERS_CONFIG: join(root, "copilot", "providers.json") };
    const query = { operation: "agent-settings", agent: "copilot" } as const;
    const settings = await request(query);
    assert.equal(settings.operation, query.operation);
    const saved = await request({ ...query, change: { revision: settings.revision, access: "api", model: "fixture",
      protocol: "responses", baseUrl: "https://api.invalid/v1", apiKey: "fixture-only" } });
    assert.deepEqual(await request(query), saved);
    assert.doesNotMatch(JSON.stringify(saved), /fixture-only/);
  } finally { process.env = previous; }
  const nativeSessionId = randomUUID();
  assert.deepEqual(await request({ operation: "session-launch-info", nativeSessionId }), { operation: "session-launch-info", nativeSessionId, launch: null });
  const missing = await fetch(`${url}/api/machines/${machineId}-missing/workspace`, { method: "POST",
    headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ operation: "info" }) });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { error: string }).error, "Machine not found");
  assert.equal((await request({ operation: "directory", offset: 0 })).operation, "directory");
  assert.equal(server.store.sessions().length, 0);
  const missingSource = await fetch(endpoint, { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ operation: "session-fork", id: randomUUID(), launcher: "tmux",
      source: { sessionId: `${machineId}:extension:${randomUUID()}`, generation: "stale" } }),
  });
  assert.equal(missingSource.status, 409);
  assert.match((await missingSource.json() as { error: string }).error, /source disconnected or changed/);
  const login = await fetch(`${url}/api/auth/login`, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: url } });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const crossOrigin = await fetch(endpoint, { method: "POST", headers: { cookie, origin: "https://different.example", "content-type": "application/json" }, body: JSON.stringify({ operation: "info" }) });
  assert.equal(crossOrigin.status, 403);
  const rejected = new WebSocket(`${url.replace("http:", "ws:")}/bridge/machine-terminal`, { headers: { cookie, origin: "https://different.example" } });
  await assert.rejects(once(rejected, "open"), /403/);
  const terminalId = randomUUID();
  await request({ operation: "terminal-open", id: terminalId, cols: 80, rows: 24 });
  const socket = new WebSocket(`${url.replace("http:", "ws:")}/bridge/machine-terminal`, { headers: { cookie, origin: url } });
  context.after(() => socket.terminate());
  const events: TerminalEvent[] = [];
  let output = "";
  socket.on("message", data => {
    const event = JSON.parse(data.toString()) as TerminalEvent;
    events.push(event);
    if (event.type === "data") { output += event.data; socket.send(JSON.stringify({ type: "ack", cursor: event.cursor })); }
  });
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "attach", machineId, terminalId, cols: 80, rows: 24 }));
  for (let count = 0; count < 100 && !events.some(event => event.type === "ready"); count++) await delay(20);
  assert.ok(events.some(event => event.type === "ready"));
  socket.send(JSON.stringify({ type: "input", sequence: 1, data: "printf '\\nbridge-stream-%s\\n' ok\n" }));
  for (let count = 0; count < 100 && !output.includes("bridge-stream-ok"); count++) await delay(20);
  assert.match(output, /bridge-stream-ok/);
  // Pending terminal output can trigger the auth check before logout returns.
  const closed = once(socket, "close", { signal: AbortSignal.timeout(10000) });
  await fetch(`${url}/api/auth/logout`, { method: "POST", headers: { cookie, origin: url } });
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "resize", cols: 90, rows: 24 }));
  assert.equal((await closed)[0], 4401);
  await request({ operation: "terminal-close", id: terminalId });
});

test("legacy workspace declarations never receive unsupported requests or lose their daemon connection", async context => {
  const root = await mkdtemp(join(tmpdir(), "abr-workspace-legacy-"));
  const token = "legacy-workspace-fixture-token-not-production";
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home: root });
  const address = service.server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`, machineId = randomUUID();
  const socket = new WebSocket(`${origin.replace("http:", "ws:")}/bridge/daemon`, { headers: { authorization: `Bearer ${token}` } });
  context.after(async () => { socket.terminate(); await service.close(); await rm(root, { recursive: true, force: true }); });
  await once(socket, "open");
  const messages: { type: string }[] = [];
  socket.on("message", data => messages.push(JSON.parse(data.toString())));
  socket.send(JSON.stringify({ type: "snapshot", machineId, sessions: [], workspace: true }));
  const registered = once(socket, "message");
  socket.send(JSON.stringify({ type: "heartbeat" }));
  await registered;
  const response = await fetch(`${origin}/api/machines/${machineId}/workspace`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ operation: "info" }),
  });
  assert.equal(response.status, 409);
  const capabilities = await fetch(`${origin}/api/machines/${machineId}/workspace`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ operation: "session-capabilities" }),
  });
  assert.equal((await capabilities.json() as { available: boolean }).available, false);
  const launch = await fetch(`${origin}/api/machines/${machineId}/workspace`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ operation: "session-open", id: randomUUID(), launcher: "tmux" }),
  });
  assert.equal(launch.status, 409);
  socket.send(JSON.stringify({ type: "snapshot", machineId, sessions: [], workspace: true, workspaceVersion: 2, backgroundSessions: true }));
  const updated = once(socket, "message");
  socket.send(JSON.stringify({ type: "heartbeat" }));
  await updated;
  const fork = await fetch(`${origin}/api/machines/${machineId}/workspace`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ operation: "session-fork", id: randomUUID(), source: { sessionId: "source", generation: "one" }, launcher: "tmux" }),
  });
  assert.equal(fork.status, 409);
  assert.match((await fork.json() as { error: string }).error, /Update the owning daemon/);
  const launchInfo = await fetch(`${origin}/api/machines/${machineId}/workspace`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ operation: "session-launch-info", nativeSessionId: randomUUID() }),
  });
  assert.equal(launchInfo.status, 409);
  assert.match((await launchInfo.json() as { error: string }).error, /Update the owning daemon/);
  assert.equal(messages.some(message => message.type === "machine-workspace-request"), false);
  assert.equal(socket.readyState, WebSocket.OPEN);
});
