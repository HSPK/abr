import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { newer, updateRequest } from "../../dist/protocol/updates.js";
import { switchRuntime } from "../../dist/updates/activate.js";
import { UpdateCoordinator } from "../../dist/updates/coordinator.js";
import { parseRelease, verifiedArchive } from "../../dist/updates/release.js";

const file = { name: "abr-runtime.tar.gz", digest: `sha256:${createHash("sha256").update("abc").digest("hex")}`, size: 3 };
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

test("failed health check restores the previous service drop-in before restarting", async t => {
  const directory = await mkdtemp(join(tmpdir(), "abr-update-"));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, "override.conf");
  await writeFile(path, "previous");
  const starts: string[] = [];
  await assert.rejects(switchRuntime(path, "new", async () => { starts.push(await readFile(path, "utf8")); },
    async () => { throw new Error("unhealthy"); }), /unhealthy/);
  assert.deepEqual(starts, ["new", "previous"]);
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

test("only the selected sockets may prepare; server waits for all upgraded daemon snapshots", { timeout: 5000 }, async t => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `ws://127.0.0.1:${address.port}`;
  const actions: string[] = [];
  const updates = new UpdateCoordinator({
    async prepare() { actions.push("prepare"); },
    async activate(_, guard) { guard(); actions.push("activate"); },
  }, () => {}, async () => release);
  t.after(() => {
    updates.close();
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  const connect = async (id: string, version: string) => {
    const connected = new Promise<WebSocket>(resolve => server.once("connection", resolve));
    const client = new WebSocket(url);
    await once(client, "open");
    const owner = await connected;
    updates.register(id, owner, id, version);
    return { owner, next: async () => updateRequest.parse(JSON.parse((await once(client, "message"))[0].toString())) };
  };
  const a = await connect("one", "0.1.1"), b = await connect("two", "0.1.1");
  await updates.check();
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
