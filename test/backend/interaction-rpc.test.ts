import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import { InteractionProxy, InspectionProxy, type InteractionRead, type InspectionRead } from "../../dist/sessions/session-read-rpc.js";
import { HttpError } from "../../dist/shared/service.js";
import { sessionSchema, wireSchema } from "../../dist/protocol.js";
import { inspectionSnapshotSchema } from "../../dist/protocol/session-inspection-protocol.js";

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
  const read: InteractionRead = proxy.read;
  const first = read(current), second = read(current);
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
  await assert.rejects(timed.read(current), error =>
    error instanceof HttpError && error.status === 504 && /Timed out/.test(error.message));
  timed.close();
  proxy.close();
  await assert.rejects(proxy.read(current), error =>
    error instanceof HttpError && error.status === 409 && /shutting down/.test(error.message));

  current = { ...current, capabilities: { ...current.capabilities, inspection: ["todos", "tasks"] } };
  const inspection = new InspectionProxy(() => current, () => owner, 5000);
  context.after(() => inspection.close());
  const frames: ReturnType<typeof wireSchema.parse>[] = [];
  client.on("message", data => frames.push(wireSchema.parse(JSON.parse(String(data)))));
  const readInspection: InspectionRead = inspection.read;
  const reads = [readInspection(current, "todos"), readInspection(current, "todos"), readInspection(current, "tasks")];
  while (frames.filter(frame => frame.type === "session-inspection-request").length < 2) await once(client, "message");
  const requests = frames.filter(frame => frame.type === "session-inspection-request");
  assert.equal(requests.length, 2, "Only identical operation/binding reads coalesce");
  for (const request of requests) {
    const result = { ...request, type: "session-inspection-result" as const, status: "ok" as const,
      snapshot: inspectionSnapshotSchema.parse({ kind: request.kind, rows: [], total: 0, truncated: false }) };
    assert.throws(() => inspection.receive(owner, { ...result, kind: request.kind === "todos" ? "tasks" : "todos" }), /ownership/);
    inspection.receive(owner, result);
  }
  const snapshots = await Promise.all(reads);
  assert.deepEqual(snapshots.map(snapshot => snapshot.kind), ["todos", "todos", "tasks"]);
  assert.deepEqual(snapshots[0], snapshots[1]);
  const invalid = assert.rejects(inspection.read(current, "todos"), error =>
    error instanceof HttpError && error.status === 502 && /Invalid session data/.test(error.message));
  const [raw] = await once(client, "message");
  const request = wireSchema.parse(JSON.parse(String(raw)));
  assert.equal(request.type, "session-inspection-request");
  if (request.type !== "session-inspection-request") assert.fail("Expected inspection request");
  inspection.receive(owner, { ...request, type: "session-inspection-result", status: "ok",
    snapshot: { kind: "tasks", rows: [], total: 0, truncated: false } });
  await invalid;
});
