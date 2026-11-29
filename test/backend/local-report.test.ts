import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink, rename } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { localFileReference, FILE_SERVE_CHUNK_BYTES } from "../../dist/protocol/local-report-protocol.js";
import { MachineFiles } from "../../dist/workspace/machine-files.js";
import { startServer } from "../../dist/server.js";
import { startDaemon } from "../../dist/daemon.js";
import { setTimeout as delay } from "node:timers/promises";
import { MachineWorkspace } from "../../dist/workspace/machine-workspace.js";
import type { Session } from "../../dist/protocol.js";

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
test("separate-origin file server returns original bytes, relative assets, ranges and authenticated errors", async t => {
  const root = await mkdtemp(join(tmpdir(), "abr-file-server-")), folder = join(root, "project"); await mkdir(folder);
  const content = "<!doctype html><h1>Original</h1><script src='./local.js'></script>\n" + " ".repeat(2 * 1024 * 1024);
  await writeFile(join(folder, "report.html"), content); await writeFile(join(folder, "local.js"), "window.report=true;");
  const workspace = await MachineWorkspace.create(root), token = "e".repeat(64), machineId = randomUUID();
  const loginToken = "BrowserOnly-Token_".repeat(4), loginTokenFile = join(root, "browser-token");
  await writeFile(loginTokenFile, loginToken, { mode: 0o600 });
  const session: Session = { id: `${machineId}:extension:one`, machineId, nativeSessionId: "one", adapter: "extension", generation: "one",
    cwd: folder, title: "Report session", activity: "idle", connected: true, updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false } };
  let legacy = false, pausedReads = 0, pauseRead: Promise<void> | undefined, readStarted: (() => void) | undefined;
  const server = await startServer({ home: join(root, "home"), token, loginTokenFile, host: "127.0.0.1", port: 0, filePort: 0,
    workspaceCall: async (id, query) => {
      assert.equal(id, machineId);
      if (legacy && query.operation === "file-capabilities") return { operation: query.operation, assets: true, search: false, lineWindows: true };
      if (pauseRead && query.operation === "file-serve" && query.length) { pausedReads++; readStarted?.(); await pauseRead; }
      return workspace.run(query);
    } });
  t.after(async () => { workspace.close(); await server.close(); await rm(root, { recursive: true, force: true }); });
  server.store.putSession(session);
  const address = server.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, headers = { authorization: `Bearer ${token}` };
  const link = (href: string, generation = "one") => `${base}/local-report?${new URLSearchParams({ session: session.id, generation, href, origin: base })}`;
  let served = "";
  for (const href of ["./report.html", join(folder, "report.html"), pathToFileURL(join(folder, "report.html")).href]) {
    const redirect = await fetch(link(href), { headers, redirect: "manual" });
    assert.equal(redirect.status, 302); served = redirect.headers.get("location")!;
    assert.notEqual(new URL(served).origin, base);
    const response = await fetch(served, { headers });
    assert.equal(response.status, 200); assert.equal(response.headers.get("content-security-policy"), null);
    assert.equal(await response.text(), content);
  }
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { authorization: `Bearer ${loginToken}`, origin: base },
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const browserLink = await fetch(link("./report.html"), { headers: { cookie }, redirect: "manual" });
  assert.equal(browserLink.status, 302);
  const browserFile = await fetch(browserLink.headers.get("location")!, { headers: { cookie } });
  assert.equal(browserFile.status, 200);
  assert.equal(await browserFile.text(), content);
  assert.equal((await fetch(served, { headers: { authorization: `Bearer ${loginToken}` } })).status, 401);
  const script = await fetch(new URL("./local.js", served), { headers });
  assert.match(script.headers.get("content-type")!, /javascript/); assert.equal(await script.text(), "window.report=true;");
  const head = await fetch(served, { method: "HEAD", headers }); assert.equal(head.headers.get("content-length"), String(Buffer.byteLength(content)));
  const partial = await fetch(served, { headers: { ...headers, range: "bytes=10-29" } });
  assert.equal(partial.status, 206); assert.equal(await partial.text(), content.slice(10, 30));
  assert.equal((await fetch(served, { headers: { ...headers, range: "bytes=999999999-" } })).status, 416);
  assert.equal((await fetch(served)).status, 401);
  assert.equal((await fetch(new URL("/api/sessions", served), { headers })).status, 404);
  assert.equal((await fetch(served, { method: "POST", headers })).status, 405);
  assert.equal((await fetch(link("./report.html", "stale"), { headers, redirect: "manual" })).status, 409);
  let resumeRead: (() => void) | undefined;
  pauseRead = new Promise(resolve => { resumeRead = resolve; });
  const started = new Promise<void>(resolve => { readStarted = resolve; });
  const closed = new Promise<void>(resolve => { server.fileServer!.once("request", (_request, response) => response.once("close", resolve)); });
  const controller = new AbortController();
  const cancelled = fetch(served, { headers, signal: controller.signal }).catch(error => error);
  try {
    await started; controller.abort(); await closed;
    assert.equal((await cancelled).name, "AbortError");
  } finally { resumeRead!(); }
  await delay(20); assert.equal(pausedReads, 1); pauseRead = undefined;
  legacy = true; assert.equal((await fetch(link("./report.html"), { headers, redirect: "manual" })).status, 409);
  server.store.putSession({ ...session, generation: "two" });
  assert.equal((await fetch(served, { headers })).status, 409);
});
test("large files stream across the actual daemon while health stays responsive", async t => {
  const root = await mkdtemp(join(tmpdir(), "abr-file-rpc-")), file = join(root, "large.bin"), bytes = Buffer.alloc(4 * 1024 * 1024, 42);
  await writeFile(file, bytes);
  const token = "b".repeat(64), machineId = randomUUID();
  const server = await startServer({ home: join(root, "server"), token, host: "127.0.0.1", port: 0, filePort: 0 });
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  t.after(async () => { await daemon?.close(); await server.close(); await rm(root, { recursive: true, force: true }); });
  const address = server.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, headers = { authorization: `Bearer ${token}` };
  daemon = await startDaemon({ home: join(root, "daemon"), token, host: "127.0.0.1", port: 0, machineId, workspaceRoot: root, upstream: { url: base, token } });
  for (let count = 0; count < 100 && !server.store.machines().some(machine => machine.id === machineId && machine.connected); count++) await delay(20);
  const id = `${machineId}:extension:report`;
  server.store.putSession({ id, machineId, nativeSessionId: "report", adapter: "extension", generation: "one", cwd: root,
    title: "Report", connected: false, activity: "idle", updatedAt: new Date().toISOString(), capabilities: { read: true, prompt: false, interrupt: false, terminal: false } });
  const redirect = await fetch(`${base}/local-report?${new URLSearchParams({ session: id, generation: "one", href: file, origin: base })}`, { headers, redirect: "manual" });
  assert.equal(redirect.status, 302);
  const response = await fetch(redirect.headers.get("location")!, { headers });
  assert.equal((await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })).status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
});
