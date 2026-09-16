import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import WebSocket from "ws";
import { startServer } from "../server.js";
import { startHistoryFixtureServer } from "./history-fixture.js";
import { startDaemon } from "../daemon.js";
import { AbrClient } from "../client.js";
import { wireSchema, type WireMessage } from "../protocol.js";

function origin(server: Server): string {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const result = await read();
    if (ready(result)) return result;
    if (Date.now() > deadline) throw new Error("Timed out waiting for bridge state");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("authenticated extension -> daemon -> server -> client round trip, deduplication and lifecycle safety", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-integration-"));
  const token = "b".repeat(64);
  const daemonToken = "a".repeat(64);
  const server = await startServer({ host: "127.0.0.1", port: 0, token, home });
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token: daemonToken, home,
    machineId: randomUUID(), upstream: { url: origin(server.server), token },
  });
  const client = new AbrClient(origin(server.server), token);
  const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`,
    ["abr", `abr-token.${daemonToken}`]);
  const messages: WireMessage[] = [];
  socket.on("message", (data) => messages.push(wireSchema.parse(JSON.parse(data.toString()))));
  context.after(async () => {
    socket.terminate();
    await daemon.close();
    await server.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(socket, "open");
  assert.equal((await fetch(`${origin(server.server)}/api/sessions`)).status, 401);
  assert.equal((await fetch(`${origin(server.server)}/health`)).status, 200);
  const generation = randomUUID();
  const input = {
    modes: ["auto", "enqueue", "immediate"], defaultMode: "auto",
    slashCommands: [{ name: "help", description: "Show supported commands", usage: "/help" }],
  };
  socket.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: "fixture-session", generation, title: "Protocol fixture, not a live Copilot",
    cwd: "/tmp", pid: process.pid, capabilities: { read: true, prompt: true, interrupt: true, terminal: false, input },
    activity: "idle",
  } }));
  const sessions = await until(() => client.sessions(), (items) => items.some((session) => session.connected));
  const session = sessions[0]!;
  assert.equal(session.adapter, "extension");
  assert.deepEqual(session.capabilities.input, input);
  socket.send(JSON.stringify({
    type: "session-metadata", sessionId: session.id, generation,
    metadata: { user: { login: "octocat", host: "github.com" }, model: "new-model", modelName: "New Model" },
  }));
  const refreshed = await until(() => client.sessions(), (items) => items[0]?.model === "new-model");
  assert.deepEqual(refreshed[0]?.user, { login: "octocat", host: "github.com" });
  assert.equal(refreshed[0]?.modelName, "New Model");
  assert.equal(refreshed[0]?.generation, generation);
  assert.equal(refreshed[0]?.id, session.id);
  assert.deepEqual(refreshed[0]?.capabilities, session.capabilities);
  await assert.rejects(() => startDaemon({
    host: "127.0.0.1", port: Number(new URL(origin(daemon.server)).port),
    token: daemonToken, home, machineId: session.machineId,
  }), /EADDRINUSE/);
  assert.equal((await client.sessions())[0]?.connected, true);
  await until(async () => messages, (items) => items.some((message) => message.type === "registered"));
  const command = { id: randomUUID(), sessionId: session.id, generation, kind: "prompt" as const, text: "fixture prompt\n第二行" };
  const receipt = await client.submit(command);
  assert.equal(receipt.status, "queued");
  const delivered = await until(async () => messages, (items) => items.some((message) => message.type === "command"));
  const received = delivered.find((message) => message.type === "command");
  assert.ok(received?.type === "command");
  assert.deepEqual(received.command, command);
  socket.send(JSON.stringify({ type: "result", result: {
    commandId: command.id, sessionId: session.id, generation, status: "accepted",
  } }));
  await until(() => client.command(command.id), (saved) => saved.result.status === "accepted");
  assert.equal((await client.submit(command)).status, "accepted");
  assert.equal(messages.filter((message) => message.type === "command").length, 1);
  socket.send(JSON.stringify({ type: "session-metadata", sessionId: session.id, generation, metadata: {} }));
  const cleared = await until(() => client.sessions(), (items) => items[0]?.model === undefined);
  assert.equal(cleared[0]?.user, undefined);
  assert.equal((await client.submit(command)).status, "accepted", "metadata updates do not reset command receipts");
  await assert.rejects(() => client.submit({ ...command, text: "different task" }), /409/);
  await assert.rejects(() => client.submit({ ...command, mode: "enqueue" }), /409/);
  await assert.rejects(() => client.submit({ ...command, id: randomUUID(), generation: "stale" }), /409/);
  const immediate = await client.send(session, "explicit immediate fixture", "immediate");
  await until(async () => messages, (items) => items.some((message) =>
    message.type === "command" && message.command.id === immediate.commandId &&
    message.command.kind === "prompt" && message.command.mode === "immediate"));
  socket.send(JSON.stringify({ type: "result", result: {
    commandId: immediate.commandId, sessionId: session.id, generation, status: "accepted", mode: "immediate",
  } }));
  const immediateResult = await until(() => client.command(immediate.commandId), (saved) => saved.result.status === "accepted");
  assert.equal(immediateResult.result.mode, "immediate");
  const slash = await client.send(session, "/help");
  await until(async () => messages, (items) => items.some((message) =>
    message.type === "command" && message.command.id === slash.commandId && message.command.kind === "slash"));
  socket.send(JSON.stringify({ type: "result", result: {
    commandId: slash.commandId, sessionId: session.id, generation, status: "completed", output: "Supported: /help\nFixture only",
  } }));
  const slashResult = await until(() => client.command(slash.commandId), (saved) => saved.result.status === "completed");
  assert.equal(slashResult.result.output, "Supported: /help\nFixture only");
  assert.equal(slashResult.command.kind, "slash");
  assert.equal((await client.submit({ ...slashResult.command, kind: "slash", text: "/help" })).output, slashResult.result.output);
  await assert.rejects(() => client.send(session, "/clear"), /403/);
  await assert.rejects(() => client.submit({ ...command, id: randomUUID(), text: "/help" }), /400/);
  await assert.rejects(() => client.send(session, "!echo fixture"), /local Copilot terminal/);
  await assert.rejects(() => client.send(session, "Please inspect @src/example.ts"), /Write paths as ordinary text/);
  const event = {
    id: randomUUID(), sessionId: session.id, generation, type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: "fixture reply <script>not executable</script>" },
  };
  socket.send(JSON.stringify({ type: "event", event }));
  socket.send(JSON.stringify({ type: "event", event }));
  await until(async () => messages, (items) => items.filter((message) => message.type === "ack" && message.eventId === event.id).length === 2);
  await assert.rejects(() => client.history(session.id), /Native|native|history/);
  assert.equal(daemon.store.pendingEvents().length, 0);
  socket.send(JSON.stringify({ type: "event", event: {
    ...event, id: randomUUID(), type: "session.title_changed", data: { title: "Renamed SDK session" },
  } }));
  const renamed = (await until(() => client.sessions(), (items) => items[0]?.title === "Renamed SDK session"))[0]!;
  assert.equal(renamed.generation, generation);
  assert.equal(renamed.id, session.id);
  assert.equal(renamed.activity, session.activity);
  for (const data of [
    { title: "Child session title", agentId: "child" },
    { title: "Nested title", parentToolCallId: "child-launch" },
    { title: "   " },
  ]) socket.send(JSON.stringify({ type: "event", event: { ...event, id: randomUUID(), type: "session.title_changed", data } }));
  socket.send(JSON.stringify({ type: "heartbeat" }));
  await until(async () => messages, (items) => items.filter((message) => message.type === "ack").length === 6);
  assert.equal((await client.sessions())[0]?.title, "Renamed SDK session", "child, blank and heartbeat updates cannot replace the root title");
  const interrupted = await client.interrupt(session);
  const interruptFrames = await until(async () => messages, (items) => items.some((message) =>
    message.type === "command" && message.command.id === interrupted.commandId));
  assert.ok(interruptFrames.some((message) => message.type === "command" && message.command.kind === "interrupt"));
  socket.close();
  await until(() => client.sessions(), (items) => items.every((item) => !item.connected));
  await until(() => client.command(interrupted.commandId), (saved) => saved.result.status === "delivery_unknown");
  await assert.rejects(() => client.send(session, "must not reach a shell"), /409/);
});

test("read-only registrations do not acquire input capabilities", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-readonly-"));
  const token = "7".repeat(64);
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home, machineId: randomUUID() });
  const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`,
    ["abr", `abr-token.${token}`]);
  context.after(async () => {
    socket.terminate();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: "read-only", generation: randomUUID(), title: "Read only", cwd: "/tmp", activity: "idle",
    capabilities: { read: true, prompt: false, interrupt: false, terminal: false },
  } }));
  const client = new AbrClient(origin(daemon.server), token);
  const sessions = await until(() => client.sessions(), (items) => items.length === 1);
  await assert.rejects(() => client.send(sessions[0]!, "not permitted"), /403/);
  await assert.rejects(() => client.interrupt(sessions[0]!), /403/);
});

test("metadata updates cannot change a socket's session binding or command generation", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-metadata-binding-"));
  const token = "8".repeat(64);
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home, machineId: randomUUID() });
  const sockets: WebSocket[] = [];
  context.after(async () => {
    for (const socket of sockets) socket.terminate();
    await daemon.close();
    await rm(home, { recursive: true, force: true });
  });
  const client = new AbrClient(origin(daemon.server), token);
  for (const mismatch of ["session", "generation"]) {
    const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`, ["abr", `abr-token.${token}`]);
    sockets.push(socket);
    await once(socket, "open");
    const registered = once(socket, "message");
    socket.send(JSON.stringify({ type: "register", session: {
      nativeSessionId: mismatch, generation: "generation", title: "Bound metadata", cwd: process.cwd(), activity: "idle",
      capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
      user: { login: "original", host: "github.com" }, model: "original-model",
    } }));
    const [raw] = await registered;
    const response = wireSchema.parse(JSON.parse(String(raw)));
    assert.equal(response.type, "registered");
    if (response.type !== "registered") throw new Error("Missing registration");
    const closed = once(socket, "close");
    socket.send(JSON.stringify({
      type: "session-metadata",
      sessionId: mismatch === "session" ? "another-session" : response.sessionId,
      generation: mismatch === "generation" ? "different-generation" : "generation",
      metadata: { user: { login: "replacement", host: "github.com" }, model: "replacement-model" },
    }));
    const [code] = await closed;
    assert.equal(code, 1008);
    const stored = (await client.sessions()).find((entry) => entry.id === response.sessionId)!;
    assert.equal(stored.generation, "generation");
    assert.equal(stored.model, "original-model");
    assert.equal(stored.user?.login, "original");
  }
});

test("untrusted WebSocket registrations and cross-origin control are rejected", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-auth-"));
  const token = "c".repeat(64);
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home, machineId: randomUUID() });
  context.after(async () => { await daemon.close(); await rm(home, { recursive: true, force: true }); });
  for (const headers of [{ authorization: "Bearer wrong" }, { authorization: `Bearer ${token}`, origin: "https://untrusted.example" }]) {
    const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`, { headers });
    const error = await new Promise<Error>((resolve) => socket.once("error", resolve));
    assert.match(error.message, /401/);
    socket.terminate();
  }
});

test("web assets have restrictive security headers and APIs reject invalid input", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-http-"));
  const token = "d".repeat(64);
  const service = await startHistoryFixtureServer({ host: "127.0.0.1", port: 0, token, home });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const page = await fetch(`${origin(service.server)}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(await page.text(), /id="auth-form"/);
  const script = await fetch(`${origin(service.server)}/app.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type") ?? "", /javascript/);
  const invalid = await fetch(`${origin(service.server)}/api/commands`, { method: "POST", headers, body: "{}" });
  assert.equal(invalid.status, 400);
  const broken = await fetch(`${origin(service.server)}/api/commands`, { method: "POST", headers, body: "{" });
  assert.equal(broken.status, 400);
  const attachment = await fetch(`${origin(service.server)}/api/commands`, {
    method: "POST", headers, body: JSON.stringify({
      id: randomUUID(), sessionId: "fixture", generation: "g", kind: "prompt", text: "Inspect file",
      attachments: [{ type: "file", path: "fixture.ts" }],
    }),
  });
  assert.equal(attachment.status, 400);
  assert.match((await attachment.json() as { error: string }).error, /attach files in the local Copilot terminal/);
  const missing = await fetch(`${origin(service.server)}/api/sessions/unknown/events?after=-1`, { headers });
  assert.equal(missing.status, 404);
  const traversal = await fetch(`${origin(service.server)}/config.json`);
  assert.equal(traversal.status, 401);
  service.store.putSession({
    id: "history-fixture", nativeSessionId: "history-fixture", machineId: "fixture", generation: "g",
    title: "History", cwd: "/tmp", adapter: "extension", connected: false, activity: "unknown",
    updatedAt: new Date().toISOString(), capabilities: { read: true, prompt: false, interrupt: false, terminal: false },
  });
  for (const query of ["tail=true&after=0", "before=0", "before=5&after=2", "tail=invalid", "generation=", "view=invalid"]) {
    const invalidPage = await fetch(`${origin(service.server)}/api/sessions/history-fixture/events?${query}`, { headers });
    assert.equal(invalidPage.status, 400, query);
  }
  for (const path of ["/model.js", "/render.js", "/vendor/marked.js", "/vendor/purify.js"]) {
    const asset = await fetch(`${origin(service.server)}${path}`);
    assert.equal(asset.status, 200, path);
    assert.match(asset.headers.get("content-type") ?? "", /javascript/);
    await asset.arrayBuffer();
  }
  const codec = await fetch(`${origin(service.server)}/extensions/copilot/message-content.mjs`);
  assert.equal(codec.status, 200);
  await codec.arrayBuffer();
  service.store.addEvent({
    id: randomUUID(), sessionId: "history-fixture", generation: "previous-connection",
    type: "user.message", timestamp: new Date().toISOString(), data: { content: "Earlier user question" },
  });
  service.store.addEvent({
    id: randomUUID(), sessionId: "history-fixture", generation: "g",
    type: "user.message", timestamp: new Date().toISOString(), data: { content: "Agent automation", source: "agent-fixture" },
  });
  const userIndex = await fetch(`${origin(service.server)}/api/sessions/history-fixture/user-messages?tail=true&limit=1`, { headers });
  assert.equal(userIndex.status, 200);
  const index = await userIndex.json() as { messages: { preview: string; generation: string }[] };
  assert.equal(index.messages.length, 1);
  assert.equal(index.messages[0]?.preview, "Earlier user question");
  assert.equal(index.messages[0]?.generation, "previous-connection");
  service.store.addEvents(Array.from({ length: 1001 }, (_, sequence) => ({
    id: randomUUID(), sessionId: "history-fixture", generation: "g",
    type: "user.message", timestamp: new Date().toISOString(), data: { content: `Indexed question ${sequence}` },
  })));
  const bulkIndex = await fetch(`${origin(service.server)}/api/sessions/history-fixture/user-messages?tail=true&limit=1000`, { headers });
  assert.equal(bulkIndex.status, 200);
  const bulk = await bulkIndex.json() as { messages: { preview: string }[]; hasEarlier: boolean };
  assert.equal(bulk.messages.length, 1000);
  assert.equal(bulk.hasEarlier, true);
  assert.equal(bulk.messages.at(-1)?.preview, "Indexed question 1000");
  for (const path of ["user-messages?limit=1001", "events?limit=501"]) {
    const oversized = await fetch(`${origin(service.server)}/api/sessions/history-fixture/${path}`, { headers });
    assert.equal(oversized.status, 400);
  }
  for (const path of ["/fonts/plex-sans-400.woff2", "/fonts/plex-sans-500.woff2", "/fonts/plex-sans-600.woff2", "/fonts/plex-mono-400.woff2", "/fonts/plex-mono-500.woff2"]) {
    const font = await fetch(`${origin(service.server)}${path}`);
    assert.equal(font.status, 200, path);
    assert.equal(font.headers.get("content-type"), "font/woff2");
    assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString(), "wOF2");
  }
});

test("command receipts reconcile after restart but obsolete event journals are never replayed", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-replay-"));
  const token = "e".repeat(64);
  const daemonToken = "f".repeat(64);
  let server = await startServer({ host: "127.0.0.1", port: 0, token, home });
  let serverOpen = true;
  const url = origin(server.server);
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token: daemonToken, home, machineId: randomUUID(),
    upstream: { url, token },
  });
  const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`,
    ["abr", `abr-token.${daemonToken}`]);
  const frames: WireMessage[] = [];
  socket.on("message", (data) => frames.push(wireSchema.parse(JSON.parse(data.toString()))));
  context.after(async () => {
    socket.terminate();
    await daemon.close();
    if (serverOpen) await server.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(socket, "open");
  const generation = randomUUID();
  socket.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: "replay-fixture", generation, title: "Replay fixture", cwd: "/tmp",
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, activity: "idle",
  } }));
  const client = new AbrClient(url, token);
  const sessions = await until(() => client.sessions(), (items) => items.some((item) => item.connected));
  const session = sessions[0]!;
  const receipt = await client.send(session, "receipt will arrive while server is offline");
  await until(async () => frames, (items) => items.some((item) => item.type === "command"));
  await server.close();
  serverOpen = false;
  socket.send(JSON.stringify({ type: "result", result: {
    commandId: receipt.commandId, sessionId: session.id, generation, status: "accepted",
  } }));
  const event = { id: randomUUID(), sessionId: session.id, generation, type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: "persisted while upstream is offline" } };
  socket.send(JSON.stringify({ type: "event", event }));
  await until(async () => frames, (items) => items.some((item) => item.type === "ack" && item.eventId === event.id));
  server = await startServer({ host: "127.0.0.1", port: Number(new URL(url).port), token, home });
  serverOpen = true;
  await until(() => client.sessions(), (items) => items.some((item) => item.connected));
  await until(() => client.command(receipt.commandId), (saved) => saved.result.status === "accepted");
  await assert.rejects(() => client.history(session.id), /Native|native|history/);
  assert.equal(daemon.store.pendingEvents().length, 0);
  assert.equal(frames.filter((frame) => frame.type === "command").length, 1);
});
