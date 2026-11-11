import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import { InteractionProxy } from "../interaction-rpc.js";
import { sessionSchema, wireSchema } from "../protocol.js";

test("pending reads coalesce and validate ownership, binding replacement, disconnect and timeout", async context => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connected = new Promise<WebSocket>(resolve => server.once("connection", resolve));
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await once(client, "open");
  const owner = await connected;
  context.after(async () => {
    client.terminate(); owner.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  let current = sessionSchema.parse({
    id: "fixture:extension:interactive", machineId: randomUUID(), adapter: "extension", nativeSessionId: "interactive",
    generation: randomUUID(), title: "Interactive fixture", cwd: "/fixture", connected: true, activity: "waiting_permission",
    updatedAt: new Date().toISOString(), capabilities: { read: true, prompt: true, interrupt: true, terminal: false, interactions: true },
  });
  const proxy = new InteractionProxy(() => current, () => owner, 5000);
  context.after(() => proxy.close());
  let sent = 0;
  client.on("message", () => { sent++; });
  async function nextFrame() {
    const [raw] = await once(client, "message");
    const frame = wireSchema.parse(JSON.parse(raw.toString()));
    assert.equal(frame.type, "interaction-read-request");
    return frame;
  }
  const incoming = nextFrame();
  const first = proxy.read(current), second = proxy.read(current);
  const frame = await incoming;
  assert.equal(sent, 1);
  const response = { ...frame, type: "interaction-read-result" as const, status: "ok" as const,
    snapshot: { requests: [], incomplete: false } };
  assert.throws(() => proxy.receive(client, response), /ownership/);
  proxy.receive(owner, response);
  assert.deepEqual(await first, await second);
  const changing = nextFrame();
  const stale = assert.rejects(proxy.read(current), /changed/);
  const previous = await changing;
  current = { ...current, generation: randomUUID() };
  proxy.receive(owner, { ...response, ...previous, type: "interaction-read-result" });
  await stale;
  const disconnected = assert.rejects(proxy.read(current), /disconnected/);
  proxy.invalidate(owner);
  await disconnected;
  const timed = new InteractionProxy(() => current, () => owner, 10);
  await assert.rejects(timed.read(current), /Timed out/);
  timed.close();
  proxy.close();
  await assert.rejects(proxy.read(current), /shutting down/);
});
