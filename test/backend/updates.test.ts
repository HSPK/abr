import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { newer, updateRequest } from "../../dist/protocol/updates.js";
import { version } from "../../dist/shared/version.js";
import { switchRuntime } from "../../dist/updates/activate.js";
import { UpdateCoordinator } from "../../dist/updates/coordinator.js";
import { downloadRuntime, latestRelease, parseRelease, unpackRuntime, updateArchiveName, verifiedArchive } from "../../dist/updates/release.js";
import { manualUpdate } from "../../dist/updates/runtime.js";

const file = { name: "erga-runtime.tar.gz", digest: `sha256:${createHash("sha256").update("abc").digest("hex")}`, size: 3 };
const metadata = { draft: false, prerelease: false, tag_name: "v9.10.0", assets: [file] };
const release = parseRelease(metadata);

test("stable release selection compares numeric versions and verifies exact download bytes", async () => {
  assert.ok(newer(release.version, "9.9.12"));
  assert.ok(!newer(release.version, "10.0.0"));
  assert.throws(() => parseRelease({ ...metadata, prerelease: true }));
  assert.throws(() => parseRelease({ ...metadata, tag_name: "v9.10.0/other" }));
  assert.throws(() => parseRelease({ ...metadata, assets: [{ ...file, digest: null }] }));
  assert.equal((await verifiedArchive(release, new Response("abc"))).toString(), "abc");
  await assert.rejects(verifiedArchive(release, new Response("abd")), /checksum/);
  await assert.rejects(verifiedArchive(release, new Response("abcd")), /size/);
  await assert.rejects(verifiedArchive(release, new Response(null, { status: 404 })), /404/);
});

test("a transient release check failure retries once, but invalid metadata is final", async t => {
  const responses = [new Response(null, { status: 503 }), Response.json(metadata), Response.json({ ...metadata, draft: true })];
  const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift());
  assert.deepEqual(await latestRelease(), release);
  await assert.rejects(latestRelease(), /Invalid stable/);
  assert.equal(fetch.mock.callCount(), 3);
});

test("release metadata recovers after one timeout", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) throw new DOMException("timeout", "TimeoutError");
    return Response.json(metadata);
  });
  assert.deepEqual(await latestRelease(), release);
  assert.equal(calls, 2);
});

test("a timeout mid-download retries the same release from scratch with a fresh signal", async t => {
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: { signal: AbortSignal }) => {
    assert.equal(url, "https://github.com/HSPK/erga/releases/download/v9.10.0/erga-runtime.tar.gz");
    signals.push(options.signal);
    if (signals.length > 1) return new Response("abc");
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([97])); },
      pull(controller) { controller.error(new DOMException("timeout", "TimeoutError")); },
    }));
  });
  assert.equal((await downloadRuntime(release)).toString(), "abc");
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
});

test("repeated download timeouts stop after one retry and report the failed stage", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new DOMException("timeout", "TimeoutError"); });
  await assert.rejects(downloadRuntime(release), /Runtime download timed out/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("a transient gateway failure can retry but a bad digest or missing release cannot", async t => {
  const responses = [new Response(null, { status: 503 }), new Response("abc"), new Response("abd"), new Response(null, { status: 404 })];
  const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift());
  assert.equal((await downloadRuntime(release)).toString(), "abc");
  await assert.rejects(downloadRuntime(release), /checksum/);
  await assert.rejects(downloadRuntime(release), /404/);
  assert.equal(fetch.mock.callCount(), 4);
});

const staging = { skip: process.platform !== "linux" || spawnSync("flock", ["--version"]).status !== 0 };

async function runtimeFixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "abr-prepare-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = join(home, "fixture");
  const assets = join(source, "dist/web/assets");
  await mkdir(assets, { recursive: true });
  await writeFile(join(source, "dist/cli.js"), `console.log(require("../package.json").version)`);
  await writeFile(join(source, "install.js"), `
    const fs = require("node:fs");
    fs.mkdirSync("node_modules", { recursive: true });
    fs.writeFileSync("node_modules/installed", require("./package.json").version);
  `);
  const archives = new Map<string, Buffer>();
  function archive(name: string, files: string[]) {
    const bytes = execFileSync("tar", ["-czf", "-", ...files, "install.js", "package.json", "package-lock.json"], { cwd: source });
    archives.set(name, bytes);
    return { name, size: bytes.length, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  }
  async function pack(version: string, license = "MIT", worker = "shared") {
    const pkg = { name: "fixture", version, scripts: { install: "node install.js" } };
    await writeFile(join(source, "package.json"), JSON.stringify(pkg));
    await writeFile(join(source, "package-lock.json"), JSON.stringify({
      name: pkg.name, version, lockfileVersion: 3, packages: { "": { name: pkg.name, version, license } },
    }));
    await writeFile(join(assets, "worker.js"), worker);
    await writeFile(join(assets, "app.js"), version);
    const full = archive(file.name, ["dist"]);
    const compact = archive(await updateArchiveName(assets, full.digest), ["dist/cli.js", "dist/web/assets/app.js"]);
    return parseRelease({ ...metadata, tag_name: `v${version}`, assets: [full, compact] });
  }
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const name = url.split("/").at(-1)!;
    reads.push(name);
    const bytes = archives.get(name);
    return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
  });
  const prepare = (target: typeof release) => unpackRuntime(home, target, performance.now() + 60000);
  return { pack, prepare, reads, archives };
}

test("paired services share completed installs and reuse dependencies only for an unchanged lock", staging, async t => {
  const { pack, prepare, reads } = await runtimeFixture(t);
  const first = await pack("1.0.0");
  const [server, daemon] = await Promise.all([prepare(first), prepare(first)]);
  assert.equal(server, daemon);
  assert.equal(reads.length, 1);
  const patch = await prepare(await pack("1.0.1"));
  assert.notEqual(patch, server);
  await rm(server, { recursive: true });
  assert.equal(await readFile(join(patch, "node_modules/installed"), "utf8"), "1.0.0");
  const changed = await pack("1.0.2", "ISC");
  await assert.rejects(prepare({ ...changed, digest: first.digest }), /checksum/);
  const next = await prepare(changed);
  assert.equal(await readFile(join(next, "node_modules/installed"), "utf8"), "1.0.2");
});

test("compact updates verify the download, retain matching Web assets and fall back on changed bytes", staging, async t => {
  const { pack, prepare, reads, archives } = await runtimeFixture(t);
  const initial = await prepare(await pack("1.0.0"));
  const patch = await pack("1.0.1");
  assert.ok(patch.update);
  await assert.rejects(prepare({ ...patch, update: { ...patch.update, digest: file.digest } }), /checksum/);
  const installed = await prepare(patch);
  assert.deepEqual(reads, [file.name, patch.update.name, patch.update.name]);
  await rm(initial, { recursive: true });
  const worker = join(installed, "dist/web/assets/worker.js");
  assert.equal(await readFile(worker, "utf8"), "shared");
  assert.equal(await readFile(join(installed, "dist/web/assets/app.js"), "utf8"), "1.0.1");
  const next = await prepare(await pack("1.0.2", "MIT", "edited"));
  assert.equal(reads.at(-1), file.name);
  assert.equal(await readFile(join(next, "dist/web/assets/worker.js"), "utf8"), "edited");
  assert.equal(await readFile(worker, "utf8"), "shared");
  const missing = await pack("1.0.3", "MIT", "edited");
  assert.ok(missing.update);
  archives.delete(missing.update.name);
  await prepare(missing);
  assert.deepEqual(reads.slice(-2), [missing.update.name, file.name]);
});

test("failed health check restores the previous service drop-in before restarting", async t => {
  const directory = await mkdtemp(join(tmpdir(), "erga-update-"));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, "override.conf");
  await writeFile(path, "previous");
  const starts: string[] = [];
  await assert.rejects(switchRuntime(path, "new", async () => { starts.push(await readFile(path, "utf8")); },
    async () => { throw new Error("unhealthy"); }), /unhealthy/);
  assert.deepEqual(starts, ["new", "previous"]);
});

async function skillFixture(t: TestContext) {
  const runtime = await mkdtemp(join(tmpdir(), "abr-skill-update-"));
  t.after(() => rm(runtime, { recursive: true, force: true }));
  const copilotHome = join(runtime, "custom copilot home");
  const installed = join(copilotHome, "skills", "erga", "SKILL.md");
  const next = join(runtime, "docs", "skills", "erga");
  await mkdir(next, { recursive: true });
  await writeFile(join(next, "SKILL.md"), "updated skill");
  const previous = await readFile(new URL("../../docs/skills/erga/SKILL.md", import.meta.url), "utf8");
  const activate = (verify = async () => {}) =>
    switchRuntime(join(runtime, "override.conf"), "new", async () => {}, verify, { runtime, copilotHome });
  return { activate, copilotHome, installed, previous };
}

test("a managed daemon updates the installed skill only after a successful health check", async t => {
  const { activate, copilotHome, installed, previous } = await skillFixture(t);
  await mkdir(join(copilotHome, "skills", "erga"), { recursive: true });
  await writeFile(installed, previous);
  await assert.rejects(activate(async () => { throw new Error("unhealthy"); }), /unhealthy/);
  assert.equal(await readFile(installed, "utf8"), previous);
  await activate(async () => { assert.equal(await readFile(installed, "utf8"), previous); });
  assert.equal(await readFile(installed, "utf8"), "updated skill");
});

test("automatic updates leave absent, customized and linked skills alone", async t => {
  const { activate, copilotHome, installed, previous } = await skillFixture(t);
  await activate();
  await assert.rejects(readFile(installed), { code: "ENOENT" });
  await mkdir(join(copilotHome, "skills", "erga"), { recursive: true });
  await writeFile(installed, previous.replace("name: erga", "name: dev"));
  await activate();
  assert.equal(await readFile(installed, "utf8"), previous.replace("name: erga", "name: dev"));
  await rm(installed);
  const linked = join(copilotHome, "linked.md");
  await writeFile(linked, previous);
  await symlink(linked, installed);
  await activate();
  assert.equal(await readFile(installed, "utf8"), previous);
});

test("update checks fail explicitly and busy Teams prevents preparation", async () => {
  const runtime = { async prepare() { assert.fail(); }, async activate() { assert.fail(); } };
  const offline = new UpdateCoordinator(runtime, () => {}, async () => { throw new Error("offline"); });
  await offline.check();
  assert.equal(offline.status().error, "offline");
  assert.throws(() => offline.install(release.version), /unavailable/);
  const busy = new UpdateCoordinator(runtime, () => { throw new Error("Teams busy"); }, async () => release);
  await busy.check();
  busy.install(release.version);
  await tick();
  assert.equal(busy.status().error, "Teams busy");
});

async function fleet(t: TestContext, latest = () => release.version) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `ws://127.0.0.1:${address.port}`;
  const actions: string[] = [];
  const updates = new UpdateCoordinator({
    async prepare() { actions.push("prepare"); },
    async activate(_, guard) { guard(); actions.push("activate"); },
  }, () => {}, async () => ({ ...release, version: latest() }));
  t.after(() => {
    updates.close();
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  const connect = async (id: string, version?: string) => {
    const connected = new Promise<WebSocket>(resolve => server.once("connection", resolve));
    const client = new WebSocket(url);
    await once(client, "open");
    const owner = await connected;
    updates.register(id, owner, id, version);
    const next = async () => updateRequest.parse(JSON.parse((await once(client, "message"))[0].toString()));
    return { owner, next };
  };
  await updates.check();
  return { connect, updates, actions };
}

test("manual-only daemons do not block managed peers or the server and are rechecked on reconnect", { timeout: 5000 }, async t => {
  const { connect, updates, actions } = await fleet(t);
  await connect("legacy");
  const old = await connect("custom", "0.1.6"), local = await connect("foreground", version), managed = await connect("managed", version);
  const requests = Promise.all([old.next(), local.next(), managed.next()]);
  updates.install(release.version);
  const [a, b, c] = await requests;
  const activate = managed.next();
  updates.receive(old.owner, { type: "update-reply", id: a.id, error: "Automatic updates require abr-daemon.service under user systemd." });
  updates.receive(local.owner, { type: "update-reply", id: b.id, error: manualUpdate("daemon") });
  updates.receive(managed.owner, { type: "update-reply", id: c.id });
  assert.equal((await activate).action, "activate");
  await connect("managed", release.version);
  await tick();
  assert.deepEqual(actions, ["prepare", "activate"]);
  assert.deepEqual(updates.status().daemons.filter(d => !d.version).map(d => d.id), ["legacy", "custom", "foreground"]);
  await connect("custom", release.version);
  assert.equal(updates.status().daemons.find(d => d.id === "custom")?.version, release.version);
});

test("an unsupported service reported during activation is a failure, never a skip", { timeout: 5000 }, async t => {
  const { connect, updates, actions } = await fleet(t);
  const peer = await connect("desk", version);
  const prepare = peer.next();
  updates.install(release.version);
  const request = await prepare;
  const activate = peer.next();
  updates.receive(peer.owner, { type: "update-reply", id: request.id });
  const activation = await activate;
  assert.equal(activation.action, "activate");
  updates.receive(peer.owner, { type: "update-reply", id: activation.id, error: manualUpdate("daemon") });
  await tick();
  assert.equal(updates.status().phase, "failed");
  assert.equal(updates.status().daemons[0]?.version, version);
  assert.deepEqual(actions, ["prepare"]);
});

test("only the selected sockets may prepare; server waits for all upgraded daemon snapshots", { timeout: 5000 }, async t => {
  const { connect, updates, actions } = await fleet(t);
  const a = await connect("one", "0.1.1"), b = await connect("two", "0.1.1");
  const pa = a.next(), pb = b.next();
  updates.install(release.version);
  assert.throws(() => updates.install(release.version), /unavailable/);
  const first = await pa, second = await pb;
  assert.equal(first.action, "prepare");
  updates.receive(b.owner, { type: "update-reply", id: first.id });
  updates.receive(b.owner, { type: "update-reply", id: second.id });
  await tick();
  assert.equal(updates.status().phase, "preparing");
  const aa = a.next(), ab = b.next();
  updates.receive(a.owner, { type: "update-reply", id: first.id });
  assert.equal((await aa).action, "activate");
  updates.receive(b.owner, { type: "update-reply", id: (await ab).id });
  await connect("one", release.version);
  await tick();
  assert.deepEqual(actions, ["prepare"]);
  await connect("two", release.version);
  await tick();
  assert.deepEqual(actions, ["prepare", "activate"]);
});

test("a changed release on one daemon invalidates the target immediately across the fleet", { timeout: 5000 }, async t => {
  let target = release.version;
  const { connect, updates, actions } = await fleet(t, () => target);
  const a = await connect("one", "0.1.1"), b = await connect("two", "0.1.1");
  const first = a.next(), second = b.next();
  updates.install(target);
  updates.receive(a.owner, { type: "update-reply", id: (await first).id, error: "Disk full" });
  updates.receive(b.owner, { type: "update-reply", id: (await second).id, error: "The latest release changed. Check again." });
  await tick();
  assert.match(updates.status().error!, /one: Disk full.*two: The latest release changed/);
  assert.equal(updates.status().latest, null);
  assert.throws(() => updates.install(target), /unavailable/);
  target = "9.11.0";
  await updates.check();
  assert.equal(updates.status().latest, target);
  assert.deepEqual(actions, ["prepare"]);
});

test("a daemon reconnecting on the old version blocks server activation even if its peers upgraded", { timeout: 5000 }, async t => {
  const { connect, updates, actions } = await fleet(t);
  const a = await connect("one", "0.1.1"), b = await connect("two", "0.1.1");
  const first = a.next(), second = b.next();
  updates.install(release.version);
  const [one, two] = await Promise.all([first, second]);
  const activated = Promise.all([a.next(), b.next()]);
  updates.receive(a.owner, { type: "update-reply", id: one.id });
  updates.receive(b.owner, { type: "update-reply", id: two.id });
  await activated;
  await connect("one", release.version);
  await connect("two", "0.1.1");
  await tick();
  assert.equal(updates.status().phase, "failed");
  assert.match(updates.status().error!, /two: Reconnected without the requested version/);
  assert.deepEqual(actions, ["prepare"]);
});

test("daemon-only catch-up rechecks earlier reconnections and retries only outdated machines", { timeout: 5000 }, async t => {
  const { connect, updates, actions } = await fleet(t, () => version);
  const a = await connect("one", "0.1.1"), b = await connect("two", "0.1.1");
  await connect("current", version);
  await connect("ahead", release.version);
  const first = a.next(), second = b.next();
  updates.install(version);
  const [one, two] = await Promise.all([first, second]);
  const activateA = a.next(), activateB = b.next();
  updates.receive(a.owner, { type: "update-reply", id: one.id });
  updates.receive(b.owner, { type: "update-reply", id: two.id });
  assert.equal((await activateA).action, "activate");
  assert.equal((await activateB).action, "activate");
  const reconnected = await connect("one", version);
  updates.disconnect("one", reconnected.owner);
  await connect("two", version);
  await tick();
  assert.equal(updates.status().phase, "failed");
  assert.match(updates.status().error!, /versions could not be confirmed/);
  const retry = await connect("one", "0.1.1");
  const prepare = retry.next();
  updates.install(version);
  const request = await prepare;
  assert.equal(request.action, "prepare");
  const activate = retry.next();
  updates.receive(retry.owner, { type: "update-reply", id: request.id });
  assert.equal((await activate).action, "activate");
  await connect("one", version);
  await tick();
  assert.equal(updates.status().phase, "idle");
  assert.deepEqual(actions, []);
});
