import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import type { Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { startServer } from "../server.js";
import { startDaemon } from "../daemon.js";
import { AbrClient } from "../client.js";
import { BridgeStore } from "../store.js";
import { wireSchema, type Session, type TerminalAdapter, type TerminalReadRequest, type WireMessage } from "../protocol.js";

const token = "terminal-test-token-".repeat(4);
function origin(server: Server): string {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}
function target(machineId = "machine", name: "tmux" | "herdr" = "tmux", nativeSessionId = "pane"): Session {
  return {
    id: `${machineId}:${name}:${nativeSessionId}`, nativeSessionId, machineId, adapter: name,
    generation: "g", title: "Terminal fixture", cwd: process.cwd(), connected: true, activity: "idle",
    capabilities: { read: true, terminal: true, prompt: false, interrupt: false },
    updatedAt: new Date().toISOString(),
  };
}
async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for fixture state");
    await sleep(10);
  }
}
function terminalUrl(server: Server, session: Session): string {
  return `${origin(server)}/api/sessions/${encodeURIComponent(session.id)}/terminal?generation=${session.generation}`;
}
function get(url: string) {
  return fetch(url, { headers: { authorization: `Bearer ${token}` } });
}
function journalCounts(path: string): Record<string, number> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Object.fromEntries(["events", "event_projection", "event_search", "tool_details", "commands"]
      .map((table) => [table, db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
        ? Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n) : 0]));
  } finally { db.close(); }
}
async function peer(server: Server, machineId: string, sessions: Session[]): Promise<{ socket: WebSocket; messages: WireMessage[] }> {
  const socket = new WebSocket(`${origin(server).replace("http:", "ws:")}/bridge/daemon`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const messages: WireMessage[] = [];
  socket.on("message", (data) => messages.push(wireSchema.parse(JSON.parse(data.toString()))));
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "snapshot", machineId, sessions }));
  return { socket, messages };
}
function requests(messages: WireMessage[]): TerminalReadRequest[] {
  return messages.filter((message): message is TerminalReadRequest => message.type === "terminal-read-request");
}
function reply(socket: WebSocket, request: TerminalReadRequest, content = "visible now"): void {
  socket.send(JSON.stringify({
    ...request, type: "terminal-read-result", status: "ok", content,
    capturedAt: new Date().toISOString(), truncated: false,
  }));
}

test("discovery never reads terminals; local and remote on-demand reads share only a bounded memory cache", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-terminal-"));
  let discovered = [target(), target("machine", "herdr")];
  let polls = 0;
  let reads = 0;
  const adapters: TerminalAdapter[] = (["tmux", "herdr"] as const).map((name) => ({
    name,
    async discover() { polls++; return discovered.filter((session) => session.adapter === name); },
    async read() { reads++; await sleep(60); return `\x1b[31mvisible ${name}\x1b[0m\x07`; },
    async send() { throw new Error("No input permitted"); }, async interrupt() { throw new Error("No input permitted"); },
  }));
  const server = await startServer({ host: "127.0.0.1", port: 0, token, home });
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token, home, machineId: "machine", adapters, pollIntervalMs: 25,
    upstream: { url: origin(server.server), token },
  });
  context.after(async () => {
    await daemon.close(); await server.close(); await rm(home, { recursive: true, force: true });
  });
  const local = new AbrClient(origin(daemon.server), token);
  const remote = new AbrClient(origin(server.server), token);
  await until(() => polls >= 6 && server.store.sessions().filter((session) => session.connected).length === 2);
  assert.equal(reads, 0);
  const before = [journalCounts(join(home, "daemon.sqlite")), journalCounts(join(home, "server.sqlite"))];
  const tmux = discovered[0]!;
  const values = await Promise.all([remote.terminal(tmux), remote.terminal(tmux), local.terminal(tmux)]);
  assert.equal(reads, 1);
  assert.equal(values[0]!.content, "visible tmux");
  assert.deepEqual(values[0], values[2]);
  assert.equal(values[0]!.truncated, false);
  await local.terminal(tmux);
  assert.equal(reads, 1);
  await remote.terminal(discovered[1]!);
  assert.equal(reads, 2);
  await sleep(1050);
  await remote.terminal(tmux);
  assert.equal(reads, 3);
  assert.deepEqual([journalCounts(join(home, "daemon.sqlite")), journalCounts(join(home, "server.sqlite"))], before);
  assert.equal((await fetch(terminalUrl(server.server, tmux))).status, 401);
  assert.equal((await get(terminalUrl(server.server, tmux).split("?")[0]!)).status, 400);
  assert.equal((await get(`${terminalUrl(server.server, tmux)}&generation=g`)).status, 400);
  await assert.rejects(remote.terminal({ ...tmux, generation: "old" }), /409/);
  await assert.rejects(local.terminal({ ...tmux, id: "arbitrary:pid:123" }), /404/);
  await assert.rejects(remote.send(tmux, "no opt-in"), /403/);
  discovered = [discovered[1]!];
  await until(() => server.store.getSession(tmux.id)?.connected === false);
  await assert.rejects(remote.terminal(tmux), /409/);
  await assert.rejects(local.terminal(tmux), /409/);
  discovered.push({ ...tmux, generation: "next" });
  await until(() => server.store.getSession(tmux.id)?.generation === "next");
  await assert.rejects(remote.terminal(tmux), /409/);
  await remote.terminal(discovered[1]!);
  assert.equal(reads, 4);
});

test("local terminal reads reject stored sessions not owned or discovered by a readable terminal adapter", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-terminal-target-"));
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home, machineId: "machine" });
  context.after(async () => { await daemon.close(); await rm(home, { recursive: true, force: true }); });
  const client = new AbrClient(origin(daemon.server), token);
  const forged = target("other");
  daemon.store.putSession(forged);
  await assert.rejects(client.terminal(forged), /403/);
  const unknown = target("machine", "tmux", "not-discovered");
  daemon.store.putSession(unknown);
  await assert.rejects(client.terminal(unknown), /409/);
  const processSession = { ...target(), id: "machine:process:123", nativeSessionId: "123", adapter: "process" as const };
  daemon.store.putSession(processSession);
  await assert.rejects(client.terminal(processSession), /403/);
});

test("daemon invalidates delayed terminal results on discovery generation transitions", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-terminal-stale-"));
  let current = target();
  let release!: (value: string) => void;
  let started = false;
  const adapter: TerminalAdapter = {
    name: "tmux", async discover() { return [current]; },
    async read() { started = true; return new Promise<string>((resolve) => { release = resolve; }); },
    async send() {}, async interrupt() {},
  };
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home, machineId: "machine", adapters: [adapter], pollIntervalMs: 20 });
  context.after(async () => { await daemon.close(); await rm(home, { recursive: true, force: true }); });
  await until(() => Boolean(daemon.store.getSession(current.id)));
  const response = get(terminalUrl(daemon.server, current));
  await until(() => started);
  current = { ...current, generation: "next" };
  assert.equal((await response).status, 409);
  release("stale content must never enter a cache");
  assert.throws(() => daemon.store.history(current.id), /Persistent history is disabled/);
});

test("server validates RPC sender and binding, coalesces requests and discards disconnected reads", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-terminal-rpc-"));
  const server = await startServer({ host: "127.0.0.1", port: 0, token, home });
  const session = target();
  const owner = await peer(server.server, "machine", [session]);
  const attacker = await peer(server.server, "other", [target("other")]);
  context.after(async () => {
    owner.socket.terminate(); attacker.socket.terminate();
    await server.close(); await rm(home, { recursive: true, force: true });
  });
  await until(() => Boolean(server.store.getSession(session.id)));
  const one = get(terminalUrl(server.server, session));
  const two = get(terminalUrl(server.server, session));
  await until(() => requests(owner.messages).length === 1);
  await sleep(30);
  assert.equal(requests(owner.messages).length, 1);
  const request = requests(owner.messages)[0]!;
  reply(attacker.socket, request, "wrong owner");
  await once(attacker.socket, "close");
  reply(owner.socket, request);
  assert.equal((await one).status, 200);
  assert.equal((await (await two).json() as { content: string }).content, "visible now");
  assert.deepEqual(journalCounts(join(home, "server.sqlite")), {
    events: 0, event_projection: 0, event_search: 0, tool_details: 0, commands: 0,
  });
  const stale = get(terminalUrl(server.server, session));
  await until(() => requests(owner.messages).length === 2);
  const staleRequest = requests(owner.messages)[1]!;
  owner.socket.send(JSON.stringify({ type: "session", session: { ...session, generation: "next" } }));
  reply(owner.socket, staleRequest, "discard me");
  assert.equal((await stale).status, 409);
  const disconnected = get(terminalUrl(server.server, { ...session, generation: "next" }));
  await until(() => requests(owner.messages).length === 3);
  owner.socket.close();
  assert.equal((await disconnected).status, 409);
  const replacement = await peer(server.server, "machine", [{ ...session, generation: "next" }]);
  context.after(() => replacement.socket.terminate());
  await until(() => server.store.getSession(session.id)?.connected === true);
  const wrongGeneration = get(terminalUrl(server.server, { ...session, generation: "next" }));
  await until(() => requests(replacement.messages).length === 1);
  reply(replacement.socket, { ...requests(replacement.messages)[0]!, generation: "wrong" });
  assert.equal((await wrongGeneration).status, 409);
});

test("server terminal timeouts and bounded waiters are cleaned up for subsequent requests", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-terminal-timeout-"));
  const server = await startServer({ host: "127.0.0.1", port: 0, token, home });
  const sessions = Array.from({ length: 34 }, (_, index) => target("machine", "tmux", String(index)));
  const owner = await peer(server.server, "machine", sessions);
  context.after(async () => {
    owner.socket.terminate(); await server.close(); await rm(home, { recursive: true, force: true });
  });
  await until(() => server.store.sessions().length === sessions.length);
  const timedOut = await get(terminalUrl(server.server, sessions[0]!));
  assert.equal(timedOut.status, 504);
  assert.match((await timedOut.json() as { error: string }).error, /Timed out/);
  reply(owner.socket, requests(owner.messages)[0]!, "late output");
  const retry = get(terminalUrl(server.server, sessions[0]!));
  await until(() => requests(owner.messages).length === 2);
  reply(owner.socket, requests(owner.messages)[1]!, "fresh retry");
  assert.equal((await (await retry).json() as { content: string }).content, "fresh retry");
  const failed = get(terminalUrl(server.server, sessions[0]!));
  await until(() => requests(owner.messages).length === 3);
  owner.socket.send(JSON.stringify({
    ...requests(owner.messages)[2]!, type: "terminal-read-result", status: "error", httpStatus: 502, error: "Adapter unavailable",
  }));
  const failure = await failed;
  assert.equal(failure.status, 502);
  assert.deepEqual(await failure.json(), { error: "Adapter unavailable" });
  const pending = sessions.slice(0, 32).map((session) => get(terminalUrl(server.server, session)));
  await until(() => requests(owner.messages).length === 35);
  assert.equal((await get(terminalUrl(server.server, sessions[33]!))).status, 429);
  owner.socket.close();
  for (const result of await Promise.all(pending)) assert.equal(result.status, 409);
});

test("daemon and server reject terminal.snapshot without ACK or journal writes, but retain SDK ACKs", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-terminal-reject-"));
  const server = await startServer({ host: "127.0.0.1", port: 0, token, home });
  const daemon = await startDaemon({ host: "127.0.0.1", port: 0, token, home, machineId: "local" });
  const remote = await peer(server.server, "machine", [target()]);
  const extension = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`, ["abr", `abr-token.${token}`]);
  const extensionMessages: WireMessage[] = [];
  extension.on("message", (data) => extensionMessages.push(wireSchema.parse(JSON.parse(data.toString()))));
  context.after(async () => {
    remote.socket.terminate(); extension.terminate(); await daemon.close(); await server.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(extension, "open");
  extension.send(JSON.stringify({ type: "register", session: {
    nativeSessionId: "sdk", generation: "g", title: "SDK", cwd: process.cwd(), activity: "idle",
    capabilities: { read: true, prompt: false, interrupt: false, terminal: false },
  } }));
  await until(() => extensionMessages.some((message) => message.type === "registered"));
  for (const fixture of [
    { socket: extension, messages: extensionMessages, service: daemon, sessionId: "local:extension:sdk" },
    { socket: remote.socket, messages: remote.messages, service: server, sessionId: target().id },
  ]) {
    const sdk = {
      id: randomUUID(), sessionId: fixture.sessionId, generation: "g",
      type: "assistant.message", timestamp: new Date().toISOString(), data: { content: "durable SDK content" },
    };
    fixture.socket.send(JSON.stringify({ type: "event", event: sdk }));
    await until(() => fixture.messages.some((message) => message.type === "ack" && message.eventId === sdk.id));
    const snapshot = { ...sdk, id: randomUUID(), type: "terminal.snapshot", data: { content: "never persist" } };
    const closed = once(fixture.socket, "close");
    fixture.socket.send(JSON.stringify({ type: "event", event: snapshot }));
    await closed;
    assert.ok(fixture.messages.some((message) => message.type === "error" && /terminal.snapshot recording is disabled/.test(message.error)));
    assert.ok(!fixture.messages.some((message) => message.type === "ack" && message.eventId === snapshot.id));
    assert.throws(() => fixture.service.store.history(fixture.sessionId), /Persistent history is disabled/);
  }
});

test("legacy terminal and SDK journals are never replayed or acknowledged after restart", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-terminal-replay-"));
  const store = new BridgeStore(join(home, "daemon.sqlite"));
  const session = target();
  store.putSession(session);
  const legacy = Array.from({ length: 230 }, () => ({
    id: randomUUID(), sessionId: session.id, generation: session.generation, type: "terminal.snapshot",
    timestamp: new Date().toISOString(), data: { content: "archived terminal" },
  }));
  const sdk = { ...legacy[0]!, id: randomUUID(), type: "assistant.message", data: { content: "durable SDK" } };
  store.addEvents([...legacy, sdk]);
  store.close();
  const server = await startServer({ host: "127.0.0.1", port: 0, token, home });
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token, home, machineId: "machine", upstream: { url: origin(server.server), token },
  });
  context.after(async () => {
    await daemon.close(); await server.close(); await rm(home, { recursive: true, force: true });
  });
  await until(() => Boolean(server.store.getSession(session.id)));
  assert.equal(daemon.store.pendingEvents().length, 0);
  assert.equal(journalCounts(join(home, "server.sqlite")).events, 0);
  const db = new DatabaseSync(join(home, "daemon.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT delivered FROM events WHERE id=?").get(legacy[0]!.id)!.delivered, 0);
    assert.equal(db.prepare("SELECT delivered FROM events WHERE id=?").get(sdk.id)!.delivered, 0);
  } finally { db.close(); }
});
