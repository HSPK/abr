import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Server } from "node:http";
import { startDaemon } from "../../dist/daemon.js";
import { startServer } from "../../dist/server.js";
import { initialize } from "../../dist/shared/config.js";
import { spaceDocSchema, spaceSelectionSchema } from "../../dist/protocol/space-protocol.js";
import { createSpaceTools } from "../../extensions/copilot/space-tools.mjs";
import { startBridge } from "../../extensions/copilot/runtime.mjs";

function origin(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

test("Space tools cross both authenticated hops, never retarget the handoff, and cannot dispatch prompts", async t => {
  const home = join(process.cwd(), `.abr-space-agent-${randomUUID()}`);
  await mkdir(home, { mode: 0o700 });
  const config = await initialize(home);
  const server = await startServer({ home, port: 0, host: "127.0.0.1", token: config.server.token });
  const url = origin(server.server);
  const daemon = await startDaemon({ home, port: 0, host: "127.0.0.1", machineId: config.machineId,
    token: config.daemon.token, upstream: { url, token: config.server.token } });
  config.daemon.port = Number(new URL(origin(daemon.server)).port);
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const bridges: Awaited<ReturnType<typeof startBridge>>[] = [];
  t.after(async () => {
    for (const bridge of bridges) await bridge.stop();
    await daemon.close(); await server.close(); await rm(home, { force: true, recursive: true });
  });
  let dispatches = 0;
  async function connect(nativeSessionId: string) {
    const tools = createSpaceTools();
    const bridge = await startBridge({ home, spaceTools: tools, shutdownGraceMs: 0, log: () => {}, session: {
      sessionId: nativeSessionId, on: () => () => {}, async send() { dispatches++; return ""; }, async abort() { dispatches++; },
    } });
    bridges.push(bridge);
    const sessionId = `${config.machineId}:extension:${nativeSessionId}`;
    for (let i = 0; i < 100 && server.store.getSession(sessionId)?.generation !== bridge.generation; i++) await delay(25);
    assert.equal(server.store.getSession(sessionId)?.capabilities.spaceTools, true);
    const [read, apply] = tools.tools;
    return { sessionId, generation: bridge.generation, stop: () => bridge.stop(),
      read: (handoffId: string) => read!.handler({ handoffId }, { sessionId: nativeSessionId }),
      apply: (args: unknown) => apply!.handler(args, { sessionId: nativeSessionId }),
      impersonate: (handoffId: string) => read!.handler({ handoffId }, { sessionId: "another-invocation" }),
    };
  }
  const put = async (path: string, value: unknown) => {
    const response = await fetch(url + path, { method: "POST", headers: {
      authorization: `Bearer ${config.server.token}`, "content-type": "application/json",
    }, body: JSON.stringify(value) });
    const text = await response.text();
    assert.ok(response.ok, `${response.status}: ${text}`);
    return JSON.parse(text);
  };
  const first = await connect("one"), second = await connect("two");
  const doc = spaceDocSchema.parse(await put("/api/spaces", { title: "Test Space" }));
  const path = `/api/spaces/${doc.id}`;
  const node = (title: string) => ({ id: randomUUID(), title, body: title, kind: "work", x: 10, y: 20, width: 256, height: 128 });
  const selected = node("Shared"), hidden = node("Unshared");
  const added = { ...node("Which proposal?"), status: "decision", decisionOptions: ["A", "B"] };
  const seed = spaceDocSchema.parse(await put(path + "/operations", { baseRevision: doc.revision, requestId: randomUUID(),
    operations: [selected, hidden].map(node => ({ type: "add", node })) }));
  const handoffId = randomUUID();
  assert.deepEqual(await put(path + "/grants", { requestId: handoffId, nodeIds: [selected.id],
    sessionId: first.sessionId, generation: first.generation }), { handoffId });
  const read = await first.read(handoffId);
  assert.equal(read.resultType, "success", read.textResultForLlm);
  assert.deepEqual(spaceSelectionSchema.parse(JSON.parse(read.textResultForLlm)).nodes.map(n => n.id), [selected.id]);
  assert.equal(read.textResultForLlm.includes(doc.title), false);
  assert.doesNotMatch(read.textResultForLlm, new RegExp(hidden.id));
  assert.equal((await second.read(handoffId)).resultType, "failure", "handoff UUID alone carries no authority");
  assert.equal((await first.impersonate(handoffId)).resultType, "failure");
  const batch = { requestId: randomUUID(), handoffId, baseRevision: seed.revision, operations: [
    { type: "update", id: selected.id, patch: { status: "done" } }, { type: "add", node: added },
  ] };
  const wrote = await first.apply(batch);
  assert.equal(wrote.resultType, "success", wrote.textResultForLlm);
  assert.deepEqual(JSON.parse(wrote.textResultForLlm), { spaceId: doc.id, revision: seed.revision + 1, requestId: batch.requestId });
  assert.deepEqual(await first.apply(batch), wrote, "exact retry does not duplicate work");
  const current = spaceSelectionSchema.parse(JSON.parse((await first.read(handoffId)).textResultForLlm));
  assert.deepEqual(current.nodes.map(n => n.id).sort(), [selected.id, added.id].sort());
  assert.equal(current.nodes.find(n => n.id === selected.id)?.status, "done");
  assert.deepEqual(current.nodes.find(n => n.id === added.id)?.decisionOptions, added.decisionOptions);
  assert.ok(current.changes.at(-1)?.actor.includes(first.sessionId));
  assert.equal((await first.apply({ ...batch, baseRevision: current.revision, requestId: randomUUID(),
    operations: [{ type: "update", id: added.id, patch: { status: "done" } }] })).resultType, "failure", "only the owner can resolve a decision");
  assert.equal((await first.apply({ ...batch, baseRevision: current.revision, requestId: randomUUID(),
    operations: [{ type: "update", id: hidden.id, patch: { title: "forbidden" } }] })).resultType, "failure");
  await first.stop();
  const replacement = await connect("one");
  assert.notEqual(replacement.generation, first.generation);
  assert.equal((await replacement.read(handoffId)).resultType, "failure", "a reloaded extension needs a fresh grant");
  assert.equal(dispatches, 0);
});
