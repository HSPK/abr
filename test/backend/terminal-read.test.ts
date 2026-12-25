import test from "node:test";
import assert from "node:assert/strict";
import { plainTerminalText } from "../../dist/shared/terminal-text.js";
import { terminalReadResultSchema, wireSchema, type Session, type WireMessage } from "../../dist/protocol.js";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { startServer } from "../../dist/server.js";
import { ErgaClient } from "../../dist/client.js";

function session(id = "pane", adapter: "tmux" | "herdr" | "process" | "extension" = "tmux"): Session {
  return {
    id: `machine:${adapter}:${id}`, machineId: "machine", nativeSessionId: id, generation: "generation",
    adapter, title: "Test terminal", cwd: process.cwd(), connected: true, activity: "idle",
    capabilities: { read: true, terminal: true, prompt: false, interrupt: false },
    updatedAt: new Date().toISOString(),
  };
}

test("disabled capture keeps HTTP and legacy wire compatibility without inspecting terminal bindings", { timeout: 10000 }, async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-retired-terminal-")), token = "a".repeat(64);
  const service = await startServer({ home, token, host: "127.0.0.1", port: 0 });
  const address = service.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const daemon = new WebSocket(`${base.replace("http:", "ws:")}/bridge/daemon`, { headers: { authorization: `Bearer ${token}` } });
  const frames: WireMessage[] = [];
  daemon.on("message", raw => frames.push(wireSchema.parse(JSON.parse(raw.toString()))));
  context.after(async () => { daemon.terminate(); await service.close(); await rm(home, { recursive: true, force: true }); });
  await once(daemon, "open");
  const registered = once(daemon, "message", { signal: AbortSignal.timeout(5000) });
  const target = session();
  daemon.send(JSON.stringify({ type: "snapshot", machineId: target.machineId, sessions: [target], receiptAcknowledgements: true }));
  const [registration] = await registered;
  assert.equal(wireSchema.parse(JSON.parse(registration.toString())).type, "result-ack");
  const client = new ErgaClient(base, token);
  for (const adapter of ["tmux", "herdr", "process", "extension"] as const) {
    await assert.rejects(client.terminal(session("pane", adapter)), /Terminal sessions are no longer supported/);
  }
  assert.equal((await fetch(`${base}/api/sessions/${encodeURIComponent(target.id)}/terminal`)).status, 401);
  let bindingReads = 0;
  const getSession = service.store.getSession.bind(service.store);
  const lookup = context.mock.method(service.store, "getSession", (id: string) => {
    const current = getSession(id);
    return current && new Proxy(current, { get(value, key, receiver) {
      if (key === "capabilities") bindingReads++;
      return Reflect.get(value, key, receiver);
    } });
  });
  const updated = { ...target, title: "Updated registration" };
  const changed = new Promise<void>(resolve => {
    const unsubscribe = service.store.onChange(change => {
      if (change.type === "sessions" && service.store.getSession(target.id)?.title === updated.title) {
        unsubscribe(); resolve();
      }
    });
  });
  for (const result of [
    { status: "ok", content: "Ignored legacy capture", capturedAt: new Date().toISOString(), truncated: false },
    { status: "error", httpStatus: 409, error: "Unsupported capture" },
  ]) {
    daemon.send(JSON.stringify({ type: "terminal-read-result", requestId: randomUUID(),
      sessionId: target.id, generation: target.generation, ...result }));
  }
  daemon.send(JSON.stringify({ type: "session", session: updated }));
  await changed;
  lookup.mock.restore();
  assert.equal(bindingReads, 0);
  assert.deepEqual(service.store.getSession(target.id), updated);
  assert.equal(daemon.readyState, WebSocket.OPEN);
  assert.equal(frames.some(frame => frame.type === "terminal-read-request"), false);
});

test("wire terminal result schemas are bounded and failures cannot look like empty successful reads", () => {
  const base = { type: "terminal-read-result", requestId: randomUUID(), sessionId: "s", generation: "g" };
  assert.equal(wireSchema.parse({ ...base, status: "error", httpStatus: 409, error: "Offline" }).type, base.type);
  assert.equal(terminalReadResultSchema.safeParse({ ...base, status: "ok", content: "" }).success, false);
  assert.equal(terminalReadResultSchema.safeParse({
    ...base, status: "ok", content: "x".repeat(65537), capturedAt: new Date().toISOString(), truncated: false,
  }).success, false);
  assert.equal(plainTerminalText("\x1b]0;title\x07\x1b[31mred\x1b[0m\nnext\r\x07"), "red\nnext");
});
