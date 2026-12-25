import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import { imageToken, splitImageText } from "../../extensions/copilot/message-images.mjs";
import { ErgaClient } from "../../dist/client.js";
import { approvalInventory, Approvals } from "../../dist/codex/approvals.js";
import { startCodex } from "../../dist/codex/index.js";
import { publicMessage } from "../../dist/codex/items.js";
import { CodexRpc, fields, type Fields } from "../../dist/codex/rpc.js";
import { startDaemon } from "../../dist/daemon.js";
import { validateHistoryReply } from "../../dist/history/history-rpc.js";
import type { HistoryQuery } from "../../dist/history/history-source.js";
import { sessionSchema, type Command, type Session } from "../../dist/protocol.js";
import { startServer } from "../../dist/server.js";
import { setToolDetailCapture } from "../../dist/shared/config.js";
import type { HistoryPage, SyncPage } from "../../dist/storage/store.js";

async function until(check: () => unknown, message: string) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail(message);
}

type Cleanup = () => void | Promise<void>;

async function home(t: TestContext) {
  const dir = await mkdtemp("/tmp/erga-codex-");
  const socket = join(dir, "server.sock");
  const previous = process.env.ERGA_CODEX_SOCKET;
  process.env.ERGA_CODEX_SOCKET = socket;
  const cleanup: Cleanup[] = [];
  t.after(async () => {
    // Node's after hooks run in registration order. Stop writers before removing their home.
    const errors: unknown[] = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (previous === undefined) delete process.env.ERGA_CODEX_SOCKET;
    else process.env.ERGA_CODEX_SOCKET = previous;
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    if (errors.length) throw new AggregateError(errors, "Codex fixture cleanup failed");
  });
  return { dir, socket, defer: (close: Cleanup) => cleanup.push(close) };
}

function start(defer: (close: Cleanup) => void) {
  const sessions: Session[] = [];
  const changes: string[] = [];
  const adapter = startCodex({
    machineId: "machine", publish: value => sessions.push(sessionSchema.parse(value)),
    changed: (id, generation) => changes.push(`${id}:${generation}`),
  }, ["fixture-private"]);
  defer(() => adapter.close());
  return { adapter, sessions, changes };
}

const threadId = randomUUID();
const thread = { id: threadId, cwd: "/fixture", name: "Shared", status: { type: "idle" } };
const user = { type: "userMessage", id: "user", content: [{ type: "text", text: "fixture-private question" }] };
const answer = { type: "agentMessage", id: "answer", text: "Hello" };
const png = { mimeType: "image/png" as const,
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=" };
const tool = { type: "commandExecution", id: "tool", command: "secret-command", aggregatedOutput: "hidden-output" };
const oldTurn = { id: "old", items: [user, { type: "reasoning", id: "private", content: ["hidden"] }, answer] };

async function fixture(t: TestContext, options: {
  active?: boolean; noQueue?: boolean; paginated?: boolean; long?: boolean; loseReply?: boolean; prefix?: string;
  inventory?: string[]; holdThread?: string; largePage?: boolean;
} = {}) {
  const { dir, socket, defer } = await home(t);
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const calls: { method: string; params: Fields }[] = [];
  const decisions: Fields[] = [];
  let peer: WebSocket;
  let connections = 0;
  let release: (() => void) | undefined;
  const meta = { ...thread, ...(options.active && { status: { type: "active", activeFlags: [] } }),
    ...(options.paginated && { historyMode: "paginated" }) };
  const partial = { ...answer, text: options.prefix ?? answer.text };
  const metadata = (id: string) => id === "child" || id === "direct" ?
    { ...meta, id, parentThreadId: threadId, canAcceptDirectInput: id === "direct" } : { ...meta, id };
  wss.on("connection", ws => {
    ws.on("message", bytes => {
      const { method, id, params, result } = JSON.parse(bytes.toString());
      if (!method) { decisions.push({ id, result }); return; }
      calls.push({ method, params });
      const ok = (result: unknown) => ws.send(JSON.stringify({ id, result }));
      const reject = () => ws.send(JSON.stringify({ id, error: { code: -32601, message: "unknown method" } }));
      switch (method) {
        case "initialize": return ok({ userAgent: "codex/0.180.0" });
        case "initialized": return;
        case "thread/start": {
          const id = randomUUID();
          return ok({ thread: metadata(id), model: params.model, modelProvider: params.modelProvider });
        }
        case "thread/loaded/list": {
          if (peer !== ws) { peer = ws; connections++; }
          const inventory = options.inventory ?? [threadId];
          const begin = Number(params.cursor ?? 0);
          const end = begin + params.limit;
          return ok({ data: inventory.slice(begin, end), nextCursor: end < inventory.length ? String(end) : null });
        }
        case "thread/read":
          if (params.threadId === options.holdThread && !release) {
            release = () => ok({ thread: metadata(params.threadId) });
            return;
          }
          return ok({ thread: metadata(params.threadId) });
        case "thread/resume": return ok({ thread: metadata(params.threadId), initialTurnsPage: {
          data: options.active ? [{ id: "running", status: "inProgress" }] : [],
        } });
        case "thread/queue/list": return options.noQueue ? reject() : ok({ data: [] });
        case "thread/turns/list":
          if (options.prefix) return ok({ data: [{ id: "old", items: [partial] }], nextCursor: null });
          if (options.long) {
            const page = Number(params.cursor ?? 5);
            return ok({ data: [{ id: `turn-${page}`, items: [{ ...answer, text: String(page) }] }],
              nextCursor: page > 1 ? String(page - 1) : null });
          }
          return ok(params.cursor ? { data: [oldTurn], nextCursor: null } :
            { data: [{ id: "recent", items: [tool] }], nextCursor: "older" });
        case "thread/items/list":
          if (options.largePage) {
            const end = Number(params.cursor ?? 32);
            const count = Math.min(params.limit, end);
            const text = "a".repeat(params.threadId === "oversized" ? 4194305 : 135000);
            return ok({ data: Array.from({ length: count }, (_, i) => ({
              turnId: "large", item: { ...answer, id: String(end - i), text },
            })), nextCursor: end > count ? String(end - count) : null });
          }
          return ok(params.cursor ? { data: [{ turnId: "old", item: user }], nextCursor: null } :
            { data: [{ turnId: "old", item: partial }], nextCursor: "older" });
        case "turn/start": return options.loseReply ? ws.terminate() : ok({ turn: { id: "running", status: "inProgress" } });
        case "turn/steer": return ok({ turnId: "running" });
        case "thread/queue/add": return ok({ queuedSubmission: { id: "native", clientUserMessageId: params.clientUserMessageId } });
        case "turn/interrupt": return ok({});
        default: assert.fail(`unexpected request: ${method}`);
      }
    });
  });
  server.listen(socket);
  await once(server, "listening");
  await chmod(socket, 0o600);
  defer(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await server[Symbol.asyncDispose]();
  });
  const { adapter, sessions, changes } = start(defer);
  await until(() => sessions.length, "Codex did not join");
  const session = sessions[0]!;
  const notify = (method: string, params: Fields, id?: number | string) =>
    peer.send(JSON.stringify({ method, params: { threadId, ...params }, id }));
  const target = () => ({ id: randomUUID(), sessionId: session.id, generation: session.generation });
  const read = async (query: HistoryQuery) => validateHistoryReply(session, query, await adapter.read(session, query));
  return { dir, defer, adapter, session, sessions, changes, calls, decisions, target, notify, read,
    disconnect: () => peer.terminate(), connections: () => connections, release: () => release?.() };
}

test("Codex publishes the thread returned by start without resuming or sending a first turn", async t => {
  const { adapter, calls, sessions } = await fixture(t);
  assert.equal(adapter.canLaunch?.(), true);
  const id = await adapter.openThread!("/fixture", "example-model", true);
  assert.notEqual(id, threadId);
  const created = sessions.find(s => s.nativeSessionId === id);
  assert.equal(created?.id, `machine:codex:${id}`);
  assert.equal(created?.model, "example-model");
  assert.equal(created?.connected, true);
  assert.deepEqual(calls.find(call => call.method === "thread/start")?.params,
    { cwd: "/fixture", model: "example-model", modelProvider: "erga-api", allowProviderModelFallback: false });
  assert.ok(!calls.some(call => call.method === "turn/start" || call.method === "thread/resume" && call.params.threadId === id));
  await assert.rejects(adapter.openThread!("/other", "example-model", true), /confirm/);
});

test("Codex only marks a successfully completed current turn as a response", async t => {
  const { notify, sessions } = await fixture(t);
  const turn = (id: string, status: string) => notify(status === "inProgress" ? "turn/started" : "turn/completed", { turn: { id, status } });
  turn("first", "inProgress");
  turn("older", "completed");
  turn("first", "completed");
  await until(() => sessions.at(-1)?.lastResponse?.completed, "Missing completed turn");
  assert.equal(sessions.filter(session => session.lastResponse?.completed).length, 1);
  const count = sessions.length;
  turn("second", "inProgress");
  turn("second", "interrupted");
  turn("third", "inProgress");
  turn("third", "failed");
  await until(() => sessions.length >= count + 4, "Missing interrupted or failed turns");
  assert.ok(sessions.slice(count).every(session => !session.lastResponse?.completed));
});

test("Codex joins only loaded threads and uses native start, steer, enqueue and exact interrupt", async t => {
  const { adapter, session, calls, target } = await fixture(t);
  assert.equal(session.id, `machine:codex:${threadId}`);
  assert.deepEqual(calls.slice(0, 2).map(call => call.method), ["initialize", "initialized"]);
  assert.equal(fields(calls[0]!.params.capabilities).experimentalApi, true);
  assert.deepEqual(calls.filter(c => c.method === "thread/resume").map(c => c.params), [
    { threadId, excludeTurns: true },
  ]);
  const prompt: Command = { ...target(), kind: "prompt", text: "fixture" };
  assert.equal((await adapter.dispatch(prompt)).messageId, prompt.id);
  assert.equal((await adapter.dispatch({ ...prompt, ...target(), mode: "immediate" })).status, "accepted");
  assert.equal((await adapter.dispatch({ ...prompt, ...target(), mode: "enqueue" })).status, "accepted");
  assert.equal((await adapter.dispatch({ ...target(), kind: "interrupt" })).status, "accepted");
  assert.deepEqual(calls.slice(-4).map(c => c.method), ["turn/start", "turn/steer", "thread/queue/add", "turn/interrupt"]);
  assert.equal(calls.at(-3)!.params.expectedTurnId, "running");
  assert.deepEqual(calls.at(-1)!.params, { threadId, turnId: "running" });
  assert.equal((await adapter.dispatch({ ...prompt, sessionId: "machine:codex:child" })).status, "rejected");
});

test("Codex discovers beyond 256, separates child capabilities and reads a detached thread without resuming", async t => {
  const inventory = [threadId, ...Array.from({ length: 270 }, () => randomUUID()), "child", "direct"];
  const f = await fixture(t, { inventory, holdThread: inventory[1]! });
  await until(() => f.sessions.some(s => s.nativeSessionId === "direct"), "one slow lookup stalled discovery");
  f.release();
  await until(() => f.sessions.length === inventory.length, "inventory stopped partway");
  assert.equal(new Set(f.sessions.map(s => s.id)).size, inventory.length);
  const child = f.sessions.find(s => s.nativeSessionId === "child")!;
  const direct = f.sessions.find(s => s.nativeSessionId === "direct")!;
  assert.ok(child.capabilities.read && !child.capabilities.prompt);
  const send = (s: Session) => f.adapter.dispatch({ id: randomUUID(), sessionId: s.id,
    generation: s.generation, kind: "prompt", text: "fixture" });
  assert.equal((await send(child)).status, "rejected");
  assert.equal((await send(direct)).status, "accepted");
  assert.equal(f.calls.at(-1)?.params.threadId, "direct");
  const before = f.calls.filter(c => c.method === "thread/resume").length;
  inventory.shift();
  const detached = () => f.sessions.find(s => s.nativeSessionId === threadId && !s.connected);
  await until(detached, "missing offline transition after inventory reconciliation");
  const page = await f.adapter.read(detached()!, { operation: "history", options: { tail: true } });
  assert.equal((page.data as HistoryPage).events.length, 3);
  assert.equal((await send(detached()!)).status, "rejected");
  assert.equal(f.calls.filter(c => c.method === "thread/resume").length, before);
  f.disconnect();
  const rejoined = () => f.sessions.find(s => s.nativeSessionId === "direct" && s.connected && s.generation !== direct.generation);
  await until(rejoined, "did not discover the final page after reconnect");
  assert.equal((await send(direct)).status, "rejected");
  assert.equal((await send(rejoined()!)).status, "accepted");
});

test("Codex sends only validated inline user images for start, steer and native queue", async t => {
  const f = await fixture(t);
  assert.equal(f.session.capabilities.input?.images, true);
  for (const mode of ["immediate", "immediate", "enqueue"] as const) {
    const result = await f.adapter.dispatch({ ...f.target(), kind: "prompt", mode, text: "", attachments: [png] });
    assert.equal(result.status, "accepted");
    assert.deepEqual(f.calls.at(-1)?.params.input, [{ type: "image", url: `data:image/png;base64,${png.data}` }]);
  }
  const bad = await f.adapter.dispatch({ ...f.target(), kind: "prompt", text: "",
    attachments: [{ ...png, data: "https://invalid.example" }] });
  assert.equal(bad.status, "rejected");
});

test("Codex large pages shrink on separate read connections without interrupting either subscription", async t => {
  const f = await fixture(t, { inventory: [threadId, "other", "oversized"], paginated: true, largePage: true });
  await until(() => f.sessions.length === 3, "missing subscription");
  const one = await f.read({ operation: "history", options: { tail: true, limit: 1 } });
  assert.equal((one.data as HistoryPage).events.length, 1);
  const other = f.sessions.find(s => s.nativeSessionId === "other")!;
  const many = await f.adapter.read(other, { operation: "history", options: { tail: true, limit: 32, compact: true } });
  assert.equal((many.data as HistoryPage).events.length, 32);
  const limits = f.calls.filter(call => call.method === "thread/items/list").map(call => call.params.limit);
  assert.deepEqual(limits.slice(0, 3), [1, 32, 16]);
  const oversized = f.sessions.find(s => s.nativeSessionId === "oversized")!;
  await assert.rejects(f.adapter.read(oversized, { operation: "history", options: { tail: true, limit: 1 } }), /transport budget/);
  assert.equal(f.connections(), 1);
  assert.ok(f.sessions.every(s => s.connected));
  assert.equal((await f.adapter.dispatch({ ...f.target(), kind: "prompt", text: "still attached" })).status, "accepted");
});

test("Codex consumes only matching Web image tokens and preserves interleaved input order", async t => {
  const f = await fixture(t);
  const a = { ...png, name: "first one.png" }, b = { ...png, name: "second.png",
    data: Buffer.concat([Buffer.from(png.data, "base64"), Buffer.from([0])]).toString("base64") };
  const other = imageToken("unrelated.png");
  const prompt = async (text: string, attachments: typeof a[]) => {
    const result = await f.adapter.dispatch({ ...f.target(), kind: "prompt", text, attachments });
    assert.equal(result.status, "accepted");
    return f.calls.at(-1)!.params.input as Fields[];
  };
  const single = await prompt(imageToken(a.name), [a]);
  assert.deepEqual(single.map(item => item.type), ["image"]);
  const input = await prompt(`a${imageToken(b.name)}b${imageToken(a.name)}c${other}`, [a, b]);
  assert.deepEqual(input.map(part => part.text ?? part.url), [
    "a", `data:image/png;base64,${b.data}`, "b", `data:image/png;base64,${a.data}`, `c${other}`,
  ]);
  const message = publicMessage({ type: "userMessage", content: input });
  assert.equal(message?.text, `a${imageToken("Image 1")}b${imageToken("Image 2")}c${other}`);
  assert.equal(message?.images.length, 2);
  const plain = await prompt(`literal ${other}`, [a]);
  assert.deepEqual(plain.map(part => part.text ?? part.type), [`literal ${other}`, "image"]);
  const literal = `${imageToken("Image 1")} sample [Image](abr-image:%49mage%202) `;
  const collision = publicMessage({ type: "userMessage", content: await prompt(literal, [a]) })!;
  const names = collision.images.map(image => image.name);
  assert.deepEqual(splitImageText(collision.text, names), [
    { type: "text", text: literal }, { type: "image", name: names[0] },
  ]);
  assert.equal(splitImageText(collision.text + imageToken(names[0]!), names).filter(part => part.type === "image").length, 2);
});

test("Codex rejects shared socket directories, permissive sockets and non-sockets", async t => {
  const { dir, socket, defer } = await home(t);
  const rpc = new CodexRpc(() => {}, () => {});
  await writeFile(socket, "", { mode: 0o600 });
  await assert.rejects(rpc.open(socket), /private Codex socket/);
  await rm(socket);
  const server = createServer();
  server.listen(socket);
  await once(server, "listening");
  defer(() => server[Symbol.asyncDispose]());
  await chmod(socket, 0o666);
  await assert.rejects(rpc.open(socket), /private Codex socket/);
  await chmod(socket, 0o600);
  await chmod(dir, 0o755);
  await assert.rejects(rpc.open(socket), /private Codex directory/);
});

test("Codex never retries an unconfirmed prompt when the shared server drops the response", async t => {
  const f = await fixture(t, { loseReply: true });
  const receipt = await f.adapter.dispatch({ ...f.target(), kind: "prompt", text: "lost confirmation" });
  assert.equal(receipt.status, "delivery_unknown");
  await until(() => f.sessions.at(-1)?.connected && f.sessions.at(-1)?.generation !== f.session.generation, "not rejoined");
  assert.equal(f.calls.filter(c => c.method === "turn/start").length, 1);
});

test("Codex saved backwards anchors do not skip intermediate pages on forward sync or search", async t => {
  const { read, notify, changes } = await fixture(t, { long: true });
  const search = await read({ operation: "search", options: { q: "1", limit: 1 } });
  const first = (search.data as HistoryPage).events[0]!;
  assert.equal(first.event.data.content, "1");
  const after = first.sequence;
  const all = await read({ operation: "history", options: { after, limit: 5 } });
  assert.deepEqual((all.data as HistoryPage).events.map(e => e.event.data.content), ["2", "3", "4", "5"]);
  const single = await read({ operation: "history", options: { after: after + 1, limit: 1 } });
  assert.deepEqual((single.data as HistoryPage).events.map(e => e.event.data.content), ["3"]);
  const next = await read({ operation: "sync", options: { after, usersAfter: after, limit: 2 } });
  const data = next.data as SyncPage;
  assert.equal(data.events.hasMore, true);
  assert.deepEqual(data.events.events.map(e => e.event.data.content), ["2", "3"]);
  assert.ok(data.events.cursor < data.highWatermark);
  notify("thread/reverted", {});
  await until(() => changes.length, "no history change");
  await assert.rejects(read({ operation: "history", historyEpoch: search.historyEpoch, options: {} }), /reset cursors/);
});

test("Codex active resume requires exact turn and never falls back to immediate when queue is unavailable", async t => {
  const { adapter, session, calls, target } = await fixture(t, { active: true, noQueue: true });
  assert.deepEqual(session.capabilities.input?.modes, ["immediate"]);
  assert.equal((await adapter.dispatch({ ...target(), kind: "prompt", text: "fixture", mode: "enqueue" })).status, "rejected");
  await adapter.dispatch({ ...target(), kind: "prompt", text: "fixture" });
  assert.equal(calls.at(-1)?.method, "turn/steer");
  assert.equal(calls.at(-1)?.params.expectedTurnId, "running");
  assert.ok(!calls.some(c => c.method === "turn/start" || c.method === "thread/queue/add"));
});

for (const paginated of [false, true]) test(`Codex ${paginated ? "item" : "turn"} pages preserve cursors and redact native content`, async t => {
  const { read, calls } = await fixture(t, { paginated });
  const method = paginated ? "thread/items/list" : "thread/turns/list";
  const first = await read({ operation: "history", options: { tail: true, limit: 1 } });
  const head = first.data as HistoryPage;
  assert.equal(head.hasEarlier, true);
  assert.equal(calls.filter(c => c.method === method).length, 1);
  const older = (await read({ operation: "history", historyEpoch: first.historyEpoch,
    options: { before: head.oldestCursor! } })).data as HistoryPage;
  assert.equal(older.hasEarlier, false);
  assert.equal(calls.at(-1)?.params.cursor, "older");
  assert.deepEqual([...older.events, ...head.events].map(e => e.event.type),
    ["user.message", "assistant.message", ...(!paginated ? ["tool.execution_complete"] : [])]);
  assert.doesNotMatch(JSON.stringify([older, head]), /fixture-private|secret-command|hidden/);
  const forward = (await read({ operation: "history", options: { after: older.events[0]!.sequence } })).data as HistoryPage;
  assert.equal(forward.events[0]?.event.data.content, "Hello");
  await assert.rejects(read({ operation: "history", historyEpoch: "stale", options: {} }), /reset cursors/);
});

test("Codex streamed text and tool completion replace in place without exposing private events", async t => {
  const { read, notify, changes } = await fixture(t, { active: true });
  const sync = async (after: number) => (await read({ operation: "sync", options: { after, usersAfter: after } })).data as SyncPage;
  const first = await sync(0);
  const ids = { turnId: "running", itemId: "live" };
  notify("item/agentMessage/delta", { ...ids, threadId: "child", delta: "hidden" });
  notify("item/reasoning/textDelta", { ...ids, delta: "hidden" });
  notify("item/agentMessage/delta", { ...ids, delta: "Hi" });
  await until(() => changes.length, "no live change");
  const stream = await sync(first.highWatermark);
  assert.deepEqual(stream.events.events.map(e => e.event.data.content), ["Hi"]);
  notify("item/agentMessage/delta", { ...ids, delta: "!" });
  notify("item/completed", { ...ids, item: { ...answer, id: "live", text: "Hi!" } });
  notify("item/started", { ...ids, item: { ...tool, id: "live-tool" } });
  await until(() => changes.length > 1, "no completion");
  const next = await sync(stream.highWatermark);
  assert.equal(next.events.events[0]?.sequence, stream.events.events[0]?.sequence);
  assert.equal(next.events.events[0]?.event.data.content, "Hi!");
  assert.equal(next.events.events[1]?.event.type, "tool.execution_start");
  notify("item/completed", { ...ids, item: { ...tool, id: "live-tool" } });
  await until(() => changes.length > 2, "no tool change");
  const end = await sync(next.highWatermark);
  assert.deepEqual(end.events.events.map(e => e.event.type), ["tool.execution_complete"]);
  assert.doesNotMatch(JSON.stringify(end), /hidden|secret-command/);
  const long = { turnId: "running", itemId: "long" };
  notify("item/agentMessage/delta", { ...long, delta: "a".repeat(70000) });
  notify("item/agentMessage/delta", { ...long, delta: "end" });
  await until(() => changes.length > 3, "no long delta");
  const last = await sync(end.highWatermark);
  assert.equal(last.events.events[0]?.event.data.fullContentLength, 70003);
  assert.equal(last.events.events[0]?.event.data.contentTruncated, true);
});

test("Codex joining mid-turn reconciles pre-bootstrap suffix with persisted prefix and subsequent deltas", async t => {
  const { read, notify, changes } = await fixture(t, { paginated: true });
  const ids = { turnId: "old", itemId: "answer" };
  notify("item/agentMessage/delta", { ...ids, delta: "llo" });
  await until(() => changes.length, "missing first delta");
  const first = (await read({ operation: "history", options: { tail: true } })).data as HistoryPage;
  assert.equal(first.events.at(-1)?.event.data.content, "Hello");
  notify("item/agentMessage/delta", { ...ids, delta: "!" });
  await until(() => changes.length === 2, "missing following delta");
  const next = (await read({ operation: "sync", options: {
    after: first.highWatermark, usersAfter: first.highWatermark,
  } })).data as SyncPage;
  assert.deepEqual(next.events.events.map(entry => entry.event.data.content), ["Hello!"]);
  assert.equal(next.events.events[0]!.sequence, first.events.at(-1)!.sequence);
});

for (const paginated of [false, true]) test(`Codex ${paginated ? "item" : "turn"} snapshot overlaps whole deltas only`, async t => {
  for (const [prefix, deltas, expected] of [
    ["prefix su", ["su", "ffix"], "prefix suffix"],
    ["prefix ha", ["ha", "ha"], "prefix haha"],
    ["prefix a", ["and"], "prefix aand"],
  ] as const) await t.test(expected, async context => {
    const { read, notify, changes } = await fixture(context, { paginated, prefix });
    const ids = { turnId: "old", itemId: "answer" };
    for (const delta of deltas) notify("item/agentMessage/delta", { ...ids, delta });
    await until(() => changes.length, "missing initial deltas");
    const page = async () => (await read({ operation: "history", options: { tail: true } })).data as HistoryPage;
    assert.equal((await page()).events.at(-1)?.event.data.content, expected);
    notify("item/agentMessage/delta", { ...ids, delta: "!" });
    await until(() => changes.length === 2, "missing subsequent delta");
    assert.equal((await page()).events.at(-1)?.event.data.content, `${expected}!`);
  });
});

test("Codex one-shot approvals respect native resolution, exact fingerprints, replay and generation boundaries", async t => {
  const f = await fixture(t, { active: true });
  const { adapter, notify, session, decisions, target, sessions } = f;
  const request = { turnId: "running", itemId: "one", command: "echo fixture", availableDecisions: ["accept", "decline"] };
  const method = "item/commandExecution/requestApproval";
  notify(method, request, 0);
  await until(() => sessions.at(-1)?.pendingInteractions === 1, "missing approval");
  const first = (await adapter.interactions(session)).requests[0]!;
  const response: Command = { ...target(), kind: "respond", requestId: first.requestId, requestFingerprint: first.fingerprint,
    response: { action: "allow_once" } };
  assert.equal((await adapter.dispatch({ ...response, requestFingerprint: "f".repeat(64) })).status, "rejected");
  notify("serverRequest/resolved", { requestId: 0 });
  await until(() => sessions.at(-1)?.pendingInteractions === 0, "terminal decision not observed");
  assert.equal((await adapter.dispatch(response)).status, "rejected");
  notify(method, request, 2);
  notify(method, { ...request, itemId: "two" }, "0");
  notify(method, { ...request, itemId: "two" }, 8);
  await until(() => sessions.at(-1)?.pendingInteractions === 1, "second approval missing");
  const second = (await adapter.interactions(session)).requests[0]!;
  const reply = () => adapter.dispatch({ ...response, ...target(), requestId: second.requestId, requestFingerprint: second.fingerprint });
  assert.deepEqual((await Promise.all([reply(), reply()])).map(r => r.status), ["accepted", "rejected"]);
  await until(() => decisions.length, "no approval delivered");
  assert.deepEqual(decisions, [{ id: "0", result: { decision: "accept" } }]);
  assert.equal((await adapter.interactions(session)).requests.length, 0);
  f.disconnect();
  await until(() => sessions.at(-1)?.connected && sessions.at(-1)?.generation !== session.generation, "no rejoin");
  assert.ok(sessions.some(s => !s.connected));
  assert.equal(f.connections(), 2);
  assert.equal((await adapter.dispatch({ ...target(), kind: "interrupt" })).status, "rejected");
  await assert.rejects(adapter.interactions(session), /changed/);
  notify(method, request, 11);
  notify(method, { ...request, itemId: "two" }, 12);
  notify(method, { ...request, itemId: "three", additionalPermissions: {} }, 13);
  await until(() => sessions.at(-1)?.pendingInteractions === 1, "missing restricted request");
  const pending = (await adapter.interactions(sessions.at(-1)!)).requests;
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.canRespond, false);
  assert.equal(decisions.length, 1);
});

test("Codex resolving an alias retires that callback across generations, not other approvals for the item", () => {
  const answered = new Set<string>();
  const pending = new Approvals(answered);
  const method = "item/commandExecution/requestApproval";
  const request = { threadId, turnId: "turn", itemId: "command", command: "echo fixture", approvalId: "first" };
  pending.add(method, request, 7);
  pending.add(method, request, 8);
  assert.equal(pending.snapshot().requests.length, 1);
  pending.resolve(8);
  assert.deepEqual(pending.snapshot().requests, []);
  const rejoined = new Approvals(answered);
  rejoined.add(method, request, 9);
  assert.deepEqual(rejoined.snapshot().requests, []);
  rejoined.add(method, { ...request, approvalId: "retry" }, 10);
  assert.equal(rejoined.snapshot().requests[0]?.canRespond, true);
});

test("Codex decisions roll over without disabling replies or replaying old server request IDs", async t => {
  const decisions = new Set<string>();
  const approvals = new Approvals(decisions);
  const method = "item/commandExecution/requestApproval";
  const request = { threadId, turnId: "turn", command: "echo fixture" };
  approvals.add(method, { ...request, itemId: "older" }, -1);
  for (let i = 0; i < 4200; i++) {
    approvals.add(method, { ...request, itemId: String(i), startedAtMs: 1 + i }, i);
    assert.ok(approvals.snapshot().requests[1]?.canRespond);
    approvals.resolve(i);
  }
  assert.ok(decisions.size < 4200);
  const next = new Approvals(decisions);
  next.add(method, { ...request, itemId: "older" }, -1);
  assert.equal(next.size, 1);
  next.resolve(-1);
  next.add(method, { ...request, itemId: "0" }, 0);
  next.add(method, { ...request, itemId: "0", startedAtMs: 1 }, 4200);
  next.add(method, { ...request, itemId: "4199" }, 4201);
  assert.equal(next.size, 0);
  next.add(method, { ...request, itemId: "fresh" }, 4202);
  const current = next.snapshot().requests[0]!;
  const rpc = new CodexRpc(() => {}, () => {});
  const reply = t.mock.method(rpc, "reply", async () => {});
  await next.respond(rpc, { id: randomUUID(), sessionId: "test", generation: "new", kind: "respond",
    requestId: current.requestId, requestFingerprint: current.fingerprint, response: { action: "deny" } });
  assert.deepEqual(reply.mock.calls.map(call => call.arguments), [[4202, "decline"]]);
  const other = new Approvals(decisions);
  other.add(method, { ...request, threadId: "other", itemId: "new" }, 1);
  assert.ok(other.snapshot().requests[0]?.canRespond);
});

test("Codex pending approvals advance beyond the first interaction snapshot", () => {
  const approvals = new Approvals(new Set());
  for (let i = 0; i < 50; i++) {
    approvals.add("item/commandExecution/requestApproval",
      { threadId, turnId: "turn", itemId: String(i), command: `echo ${i}` }, i);
  }
  assert.equal(approvals.snapshot().incomplete, true);
  for (let i = 0; i < 50; i++) {
    assert.equal(approvals.snapshot().requests[0]?.message, `echo ${i}`);
    approvals.resolve(i);
  }
  assert.deepEqual(approvals.snapshot(), { requests: [], incomplete: false });
});

test("Codex unrelated pending requests cannot evict an older unresolved callback across reconnect", async t => {
  const inventory = Array.from({ length: 273 }, (_, i) => `thread-${i}`);
  const f = await fixture(t, { inventory });
  await until(() => f.sessions.length === inventory.length, "not all threads joined");
  const method = "item/commandExecution/requestApproval";
  const request = (thread: number, id: number) => f.notify(method, {
    threadId: inventory[thread], turnId: "turn", itemId: `item-${id}`, command: "echo fixture",
  }, id);
  const barrier = async (title: string) => {
    f.notify("thread/name/updated", { threadId: inventory[0], threadName: title });
    await until(() => f.sessions.at(-1)?.title === title, "missing approval barrier");
  };
  const others = () => {
    for (let i = 0; i < 4096; i++) request(1 + Math.floor(i / 16), 4099 + i);
  };
  request(0, 1);
  for (let id = 2; id <= 4098; id++) {
    request(0, id);
    f.notify("serverRequest/resolved", { threadId: inventory[0], requestId: id });
  }
  others();
  await barrier("before");
  const original = f.sessions.at(-1)!;
  const old = (await f.adapter.interactions(original)).requests[0]!;
  for (const order of ["first", "last"]) {
    const count = f.sessions.length;
    f.disconnect();
    await until(() => f.sessions.length >= count + 2 * inventory.length, "not all threads rejoined");
    if (order === "first") request(0, 1);
    others();
    request(0, 2);
    request(0, 4098);
    if (order === "last") request(0, 1);
    await barrier(order);
    const totals = new Map(f.sessions.map(s => [s.id, s.pendingInteractions ?? 0]));
    assert.equal([...totals.values()].reduce((sum, value) => sum + value, 0), 4097);
    assert.equal(f.sessions.at(-1)?.pendingInteractions, 1);
  }
  const current = f.sessions.at(-1)!;
  assert.notEqual(current.generation, original.generation);
  const snapshot = await f.adapter.interactions(current);
  assert.equal(snapshot.incomplete, false);
  assert.equal(snapshot.requests.length, 1);
  const fresh = snapshot.requests[0]!;
  assert.equal(fresh.requestId, old.requestId);
  assert.ok(fresh.canRespond);
  const deny = (fingerprint: string) => f.adapter.dispatch({ kind: "respond", id: randomUUID(),
    sessionId: current.id, generation: current.generation, requestId: fresh.requestId,
    requestFingerprint: fingerprint, response: { action: "deny" } });
  assert.equal((await deny(old.fingerprint)).status, "rejected");
  assert.equal((await deny(fresh.fingerprint)).status, "accepted");
  assert.equal((await deny(fresh.fingerprint)).status, "rejected");
  request(0, 1);
  await barrier("settled");
  assert.equal((await f.adapter.interactions(current)).requests.length, 0);
  assert.deepEqual(f.decisions, [{ id: 1, result: { decision: "decline" } }]);
});

test("Codex saturated replay exceptions stay local and release capacity on resolution, turn end and inventory removal", () => {
  const decisions = new Set<string>();
  const add = (approvals: Approvals, threadId: string, id: number) =>
    approvals.add("item/commandExecution/requestApproval",
      { threadId, turnId: "turn", itemId: `item-${id}`, command: "echo fixture" }, id);
  const protect = (thread: string, count: number) => {
    const approvals = new Approvals(decisions);
    for (let i = 1; i <= count + 1; i++) add(approvals, thread, i);
    approvals.resolve(count + 1);
    return approvals;
  };
  const active = Array.from({ length: 256 }, (_, i) => protect(`active-${i}`, 16));
  const excess = protect("excess", 1);
  for (let id = 3; id <= 4099; id++) {
    add(excess, "excess", id);
    excess.resolve(id);
  }
  const replay = new Approvals(decisions);
  add(replay, "excess", 1);
  assert.equal(replay.snapshot().incomplete, true);
  assert.match(replay.snapshot().note!, /Codex terminal/);
  assert.equal(replay.snapshot().requests[0]?.canRespond, false);
  active[0]!.resolve(1);
  assert.equal(protect("reused", 1).snapshot().incomplete, false);
  active[1]!.finish("turn", "active-1");
  assert.equal(protect("reused-turn", 16).snapshot().incomplete, false);
  const pass = approvalInventory(decisions);
  pass.seen("active-2");
  pass.finish();
  assert.equal(protect("reused-offline", 16).snapshot().incomplete, false);
  const retained = new Approvals(decisions);
  add(retained, "active-2", 1);
  assert.equal(retained.snapshot().requests[0]?.canRespond, true);
});

test("Codex reconnect preserves terminal decisions for both ends of a 130-thread inventory", async t => {
  const inventory = Array.from({ length: 130 }, (_, index) => `r${index + 1}`);
  const f = await fixture(t, { inventory });
  await until(() => f.sessions.length === inventory.length, "not all threads joined");
  const request = (id: number) => f.notify("item/commandExecution/requestApproval",
    { threadId: `r${id}`, turnId: "turn", itemId: "item", command: "echo fixture" }, id);
  for (let id = 1; id <= inventory.length; id++) {
    request(id);
    f.notify("serverRequest/resolved", { threadId: `r${id}`, requestId: id });
  }
  f.notify("thread/name/updated", { threadId: "r1", threadName: "resolved" });
  await until(() => f.sessions.at(-1)?.title === "resolved", "terminal decisions did not arrive");
  f.disconnect();
  await until(() => f.sessions.filter(s => !s.connected).length === inventory.length, "missing detach");
  const cut = f.sessions.findLastIndex(s => !s.connected);
  await until(() => f.sessions.length > cut + inventory.length, "not all threads rejoined");
  request(1);
  request(130);
  f.notify("thread/name/updated", { threadId: "r1", threadName: "replayed" });
  await until(() => f.sessions.at(-1)?.title === "replayed", "replay did not arrive");
  for (const id of ["r1", "r130"]) {
    const current = f.sessions.findLast(s => s.nativeSessionId === id)!;
    assert.deepEqual((await f.adapter.interactions(current)).requests, []);
  }
  assert.equal(f.decisions.length, 0);
});

test("Codex file requests expose paths, not diffs, and never grant persistent access", async t => {
  const { adapter, session, sessions, target, notify, decisions } = await fixture(t, { active: true });
  const ids = { itemId: "file", turnId: "running" };
  notify("item/started", { ...ids, item: { id: "file", type: "fileChange", changes: [{ path: "a.txt", diff: "private" }] } });
  notify("item/fileChange/requestApproval", ids, 42);
  notify("item/fileChange/requestApproval", { ...ids, itemId: "grant", grantRoot: "/private" }, 43);
  await until(() => sessions.at(-1)?.pendingInteractions === 2, "missing file approval");
  const [once, persistent] = (await adapter.interactions(session)).requests;
  assert.equal(once?.message, "a.txt");
  assert.equal(persistent?.canRespond, false);
  const result = await adapter.dispatch({ ...target(), kind: "respond", requestId: once!.requestId,
    requestFingerprint: once!.fingerprint, response: { action: "deny" } });
  assert.equal(result.status, "accepted");
  await until(() => decisions.length, "missing file denial");
  assert.deepEqual(decisions, [{ id: 42, result: { decision: "decline" } }]);
});

test("Codex via daemon and server: durable claim dispatches once, reconnect never retries or retargets", async t => {
  const f = await fixture(t);
  await f.adapter.close();
  const options = { host: "127.0.0.1", port: 0, token: "codex-local-fixture-".repeat(3), home: f.dir };
  const server = await startServer(options);
  f.defer(() => server.close());
  const addr = server.server.address();
  assert.ok(addr && typeof addr === "object");
  const url = `http://127.0.0.1:${addr.port}`;
  const client = new ErgaClient(url, options.token);
  const daemon = await startDaemon({ ...options, machineId: "machine", upstream: { url, token: options.token } });
  f.defer(() => daemon.close());
  const lookup = async () => (await client.sessions()).find(s => s.id === f.session.id && s.connected);
  await until(lookup, "missing server inventory");
  const session = (await lookup())!;
  const data = await client.readHistory(session, { operation: "sync", options: { tail: true, after: 0, usersAfter: 0 } });
  assert.ok("users" in data && data.users.messages.length === 1);
  const details = async () => client.readHistory(session, {
    operation: "tool-details", toolCallId: "tool", historyEpoch: data.historyEpoch,
  });
  const disabled = await details();
  assert.ok("status" in disabled && disabled.status === "unavailable");
  await setToolDetailCapture(true, f.dir);
  const enabled = await details();
  assert.ok("tool" in enabled && enabled.tool?.output === "hidden-output");
  await setToolDetailCapture(false, f.dir);
  const off = await details();
  assert.ok("status" in off && off.status === "unavailable");
  const command: Command = { ...f.target(), generation: session.generation, kind: "prompt", text: "isolated", mode: "enqueue" };
  await client.submit(command);
  await until(async () => (await client.command(command.id)).result.status === "accepted", "missing acceptance");
  assert.equal((await client.submit(command)).status, "accepted");
  f.disconnect();
  await until(async () => {
    const current = await lookup();
    return current && current.generation !== session.generation;
  }, "missing reconnected thread");
  assert.equal((await client.submit(command)).status, "accepted");
  await assert.rejects(client.submit({ ...command, id: randomUUID() }), /changed|generation|stale/i);
  assert.equal(f.calls.filter(c => c.method === "thread/queue/add").length, 1);
});

const binary = process.env.ERGA_TEST_CODEX_BIN;
test("Codex launch through server and daemon uses the tested default on an already running App Server", { skip: !binary }, async t => {
  const { dir, socket, defer } = await home(t);
  const previous = process.env;
  process.env = { HOME: dir, CODEX_HOME: dir, PATH: `${dir}:/usr/bin:/bin`, ERGA_CODEX_SOCKET: socket };
  defer(() => { process.env = previous; });
  await symlink(binary!, join(dir, "codex"));
  let hits = 0;
  const provider = createServer((req, res) => {
    if (req.url !== "/v1/models" || req.headers.authorization !== "Bearer local-only") return res.writeHead(404).end();
    hits++;
    res.end(JSON.stringify({ data: [{ id: "gpt-5.4" }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  defer(() => provider[Symbol.asyncDispose]());
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const child = spawn(binary!, ["app-server", "--listen", `unix://${socket}`], { cwd: dir, stdio: "ignore" });
  defer(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill();
      await exit;
    }
  });
  await until(() => lstat(socket).catch(() => false), "App Server not listening");
  const service = { host: "127.0.0.1", port: 0, token: randomUUID() + randomUUID() };
  const server = await startServer({ ...service, home: join(dir, "server") });
  defer(() => server.close());
  const addr = server.server.address();
  assert.ok(addr && typeof addr === "object");
  const url = `http://127.0.0.1:${addr.port}`, machineId = randomUUID();
  const daemon = await startDaemon({ ...service, home: join(dir, "daemon"), machineId, workspaceRoot: dir,
    upstream: { url, token: service.token } });
  defer(() => daemon.close());
  await until(() => server.store.machines().some(m => m.connected), "daemon not connected");
  const client = new ErgaClient(url, service.token);
  const query = { operation: "agent-settings", agent: "codex" } as const;
  const first = await client.workspace(machineId, query);
  assert.equal(first.operation, "agent-settings");
  const test = { baseUrl: `http://127.0.0.1:${address.port}/v1`, protocol: "responses" as const,
    apiKey: "local-only", revision: first.revision };
  const models = await client.workspace(machineId, { ...query, test });
  assert.ok(models.operation === "agent-settings" && models.models?.[0] === "gpt-5.4");
  await client.workspace(machineId, { ...query, change: { ...test, access: "api", model: models.models[0] } });
  const ready = await client.workspace(machineId, { ...query, checkLaunch: true });
  assert.ok(ready.operation === "agent-settings" && ready.launchReady);
  const open = { operation: "session-open", id: randomUUID(), launcher: "tmux", cwd: dir,
    native: { agent: "codex", revision: ready.revision } } as const;
  const reply = await client.workspace(machineId, open);
  assert.ok(reply.operation === "session-open" && reply.agent === "codex" && reply.launcher === "app-server");
  assert.deepEqual(await client.workspace(machineId, open), reply);
  await until(async () => (await client.sessions()).some(s => s.connected && s.model === "gpt-5.4" &&
    s.id === `${machineId}:codex:${reply.nativeSessionId}`), "missing exact native registration");
  assert.equal(hits, 3);
});

test("official Codex App Server: two independent Unix clients share one thread; disconnect preserves owner", { skip: !binary }, async t => {
  const { dir, socket, defer } = await home(t);
  let responses = 0;
  let block = false;
  let replyText: string | undefined;
  const provider = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses") return res.writeHead(404).end();
    req.resume();
    const id = `fixture-${++responses}`;
    if (block) return;
    const events = [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", item: { type: "message", id, role: "assistant",
        phase: "final_answer", content: [{ type: "output_text", text: replyText ?? `local reply ${responses}` }] } },
      { type: "response.completed", response: { id } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  defer(async () => {
    provider.closeAllConnections();
    await provider[Symbol.asyncDispose]();
  });
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  await writeFile(join(dir, "config.toml"), `model = "gpt-5.4"
model_provider = "erga-api"
cli_auth_credentials_store = "file"
[model_providers.erga-api]
name = "fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`);
  const child = spawn(binary!, ["app-server", "--listen", `unix://${socket}`], {
    cwd: dir, env: { HOME: dir, CODEX_HOME: dir, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-2048); });
  defer(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill();
      const fallback = setTimeout(() => child.kill("SIGKILL"), 3000);
      try { await exit; } finally { clearTimeout(fallback); }
    }
  });
  for (let i = 0; i < 250 && child.exitCode === null && !await lstat(socket).catch(() => undefined); i++) await delay(20);
  assert.equal(child.exitCode, null, stderr);
  const turns: Fields[] = [];
  const owner = new CodexRpc((method, params) => {
    if (method === "turn/completed") turns.push(fields(params.turn));
  }, () => {});
  defer(() => owner.close());
  await owner.open(socket);
  const result = await owner.call("thread/start", { cwd: dir });
  const id = fields(result.thread).id;
  assert.equal(typeof id, "string");
  assert.equal(result.modelProvider, "erga-api");
  await owner.call("turn/start", { threadId: id, input: [{ type: "text", text: "local fixture", text_elements: [] }] });
  await until(() => turns.length, "local fixture did not finish");
  assert.equal(turns[0]?.status, "completed", JSON.stringify(turns[0]?.error));
  const { adapter, sessions, changes } = start(defer);
  await until(() => sessions.some(s => s.nativeSessionId === id && s.connected), "owner thread not attached");
  const session = sessions.find(s => s.nativeSessionId === id)!;
  const page = await adapter.read(session, { operation: "history", options: { tail: true } });
  assert.deepEqual((page.data as HistoryPage).events.map(e => e.event.data.content), ["local fixture", "local reply 1"]);
  const send = await adapter.dispatch({ kind: "prompt", id: randomUUID(), sessionId: session.id,
    generation: session.generation, text: "local second" });
  assert.equal(send.status, "accepted");
  await until(() => turns.length === 2, "owner did not receive erga turn");
  assert.equal(turns[1]?.status, "completed");
  assert.equal(responses, 2);
  await until(() => changes.length && sessions.at(-1)?.activity === "idle", "missing native notifications");
  const live = await adapter.read(session, { operation: "history", options: { tail: true } });
  assert.deepEqual((live.data as HistoryPage).events.map(e => e.event.data.content),
    ["local fixture", "local reply 1", "local second", "local reply 2"]);
  assert.ok(session.capabilities.input?.modes.includes("enqueue"));
  const target = { sessionId: session.id, generation: session.generation };
  const queue = await adapter.dispatch({ ...target, kind: "prompt", mode: "enqueue", text: "local queue", id: randomUUID() });
  assert.equal(queue.status, "accepted");
  await until(() => turns.length === 3, "native queue did not dispatch");
  assert.equal(responses, 3);
  block = true;
  await owner.call("turn/start", { threadId: id, input: [{ type: "text", text: "local held", text_elements: [] }] });
  await until(() => sessions.at(-1)?.activity === "running" && responses === 4, "held turn did not start");
  const steer = await adapter.dispatch({ ...target, kind: "prompt", text: "local steer", id: randomUUID() });
  assert.equal(steer.status, "accepted");
  const stop = await adapter.dispatch({ ...target, kind: "interrupt", id: randomUUID() });
  assert.equal(stop.status, "accepted");
  await until(() => turns.at(-1)?.status === "interrupted", "owner did not observe exact interruption");
  await adapter.close();
  assert.deepEqual((await owner.call("thread/loaded/list", {})).data, [id]);
  assert.equal(fields((await owner.call("thread/read", { threadId: id })).thread).id, id);
  block = false;
  for (let n = 1; n <= 36; n++) {
    const previous = turns.length;
    await owner.call("turn/start", { threadId: id, input: [{ type: "text", text: `Q${n}`, text_elements: [] }] });
    await until(() => turns.length > previous, "owner turn after detach did not finish");
    assert.equal(turns.at(-1)?.status, "completed");
  }
  const joined = start(defer);
  await until(() => joined.sessions.length, "long thread did not rejoin");
  const current = joined.sessions[0]!;
  assert.notEqual(current.generation, session.generation);
  const tail = (await joined.adapter.read(current, { operation: "history", options: { tail: true, limit: 100 } })).data as HistoryPage;
  const question = tail.events.find(e => e.event.data.content === "Q1")!;
  const forward = (await joined.adapter.read(current, { operation: "history", options: {
    after: question.sequence, limit: 100,
  } })).data as HistoryPage;
  assert.equal(forward.events.length, 71);
  assert.deepEqual(forward.events, tail.events.filter(e => e.sequence > question.sequence));
  assert.equal(forward.hasMore, false);
  replyText = "first " + "x".repeat(140000) + " last";
  const previous = turns.length;
  const sent = await joined.adapter.dispatch({ kind: "prompt", id: randomUUID(), sessionId: current.id,
    generation: current.generation, text: "long response", attachments: Array.from({ length: 17 }, () => png) });
  assert.equal(sent.status, "accepted");
  await until(() => turns.length > previous, "official image turn did not finish");
  assert.equal(turns.at(-1)?.status, "completed");
  const hydrated = await joined.adapter.read(current, { operation: "history", options: { tail: true, limit: 2 } });
  const [input, output] = (hydrated.data as HistoryPage).events;
  assert.equal((input!.event.data.images as unknown[]).length, 17);
  const image = await joined.adapter.read(current, { operation: "image", historyEpoch: hydrated.historyEpoch,
    eventId: input!.event.id, sequence: input!.sequence, index: 16 });
  assert.ok("status" in image.data && image.data.status === "ready" && image.data.width === 1);
  assert.equal(image.data.data, png.data);
  const matches = await joined.adapter.read(current, { operation: "search", options: { q: "xxx last" } });
  assert.equal((matches.data as HistoryPage).events[0]?.event.id, output!.event.id);
  let offset: number | undefined = 0;
  const parts: string[] = [];
  while (offset !== undefined) {
    const query: HistoryQuery = { operation: "event", historyEpoch: hydrated.historyEpoch,
      eventId: output!.event.id, sequence: output!.sequence, offset };
    const result = validateHistoryReply(current, query, await joined.adapter.read(current, query));
    assert.ok("event" in result.data);
    parts.push(String(result.data.event.data.content));
    offset = result.data.event.data.nextContentOffset as number | undefined;
  }
  assert.equal(parts.length, 3);
  assert.ok(parts.join("") === replyText);
  const created = await joined.adapter.openThread!(dir, "gpt-5.4", true);
  const launch = joined.sessions.find(s => s.nativeSessionId === created);
  assert.ok(launch?.connected && launch.model === "gpt-5.4");
  const first = await joined.adapter.dispatch({ kind: "prompt", id: randomUUID(), sessionId: launch.id,
    generation: launch.generation, text: "first local message" });
  assert.equal(first.status, "accepted");
  await until(() => joined.sessions.some(s => s.id === launch.id && s.lastResponse), "new thread did not finish");
});
