import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BridgeStore, type StoredEvent, type HistoryPage } from "../../dist/storage/store.js";
import { TeamsConnector } from "../../dist/teams/teams-connector.js";
import { TeamsClient, TeamsError, type TeamsTransport, type TeamsMessage } from "../../dist/teams/teams-client.js";
import { teamsHistoryHead, teamsReply } from "../../dist/teams/teams-replies.js";
import { NativeHistoryReader } from "../../dist/history/native-history.js";
import { TeamsStateFile } from "../../dist/teams/teams-state.js";
import { TeamsAccountReader, type TeamsAccountSelection } from "../../dist/teams/teams-accounts.js";
import { startServer } from "../../dist/server.js";
import { ErgaClient } from "../../dist/client.js";
import { sessionKey, type Session, type Command, type CommandResult } from "../../dist/protocol.js";
import { HistorySourceError, type HistoryRead } from "../../dist/history/history-source.js";

const machineId = randomUUID(), oid = randomUUID(), tenant = randomUUID();
function session(name = "one"): Session {
  return { id: sessionKey(machineId, "extension", name), machineId, adapter: "extension", nativeSessionId: name,
    title: name, generation: "generation-1", cwd: "/workspace", pid: 123, connected: true, activity: "idle",
    updatedAt: new Date().toISOString(), capabilities: { read: true, prompt: true, interrupt: true, terminal: false,
      input: { modes: ["immediate"], defaultMode: "immediate", slashCommands: [] } } };
}
async function until(predicate: () => boolean) {
  for (let count = 0; count < 300; count++) { if (predicate()) return; await delay(10); }
  assert.fail("Teams condition did not settle");
}
class Transport implements TeamsTransport {
  healthCalls = 0;
  async health() { this.healthCalls++; }
  inbox: TeamsMessage[] = [];
  forced: TeamsMessage[] | undefined;
  sends: { text: string; activityId?: string | undefined }[] = [];
  registrations: string[] = [];
  error = "";
  async identity() { if (this.error) throw new TeamsError(this.error); return { oid, tenant }; }
  async register(agent: string) { this.registrations.push(agent); }
  async poll(_agent: string, since: string, ack: string[], wait: number, signal: AbortSignal) {
    signal.throwIfAborted();
    this.inbox = this.inbox.filter(message => !ack.includes(message.cursor));
    if (this.forced) { const result = this.forced; this.forced = undefined; return result; }
    const messages = this.inbox.filter(message => message.cursor > since);
    if (!messages.length && wait) await delay(10, undefined, { signal });
    return messages;
  }
  async send(_agent: string, text: string, activityId: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted(); this.sends.push({ text, activityId });
  }
}
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "abr-teams-"));
  const store = new BridgeStore(":memory:", { history: false });
  const sessions = [session(), session("two")];
  for (const item of sessions) store.putSession(item);
  const transport = new Transport(), commands: Command[] = [], events: StoredEvent[] = [];
  let outcome: CommandResult["status"] = "accepted", onSubmit: ((command: Command, messageId: string) => void) | undefined;
  const read: HistoryRead = async (target, query) => {
    const available = events.filter(item => item.event.sessionId === target.id);
    if (query.operation === "event") return { historyEpoch: "teams-epoch", data: available.find(item => item.event.id === query.eventId)! };
    if (query.operation !== "history") throw new Error("Unexpected read");
    const matching = available.filter(item => item.sequence > (query.options.after ?? 0));
    const selected = query.options.tail ? matching.slice(-(query.options.limit ?? 64)) : matching.slice(0, query.options.limit ?? 64);
    return { historyEpoch: "teams-epoch", data: { events: selected, cursor: selected.at(-1)?.sequence ?? query.options.after ?? 0,
      oldestCursor: selected[0]?.sequence ?? null, highWatermark: available.at(-1)?.sequence ?? 0,
      hasEarlier: false, hasMore: !query.options.tail && selected.length < matching.length } };
  };
  const connectors: TeamsConnector[] = [];
  const services: (() => Promise<void>)[] = [];
  const createConnector = (historyRead = read) => {
    const connector = new TeamsConnector({ home, store, transport: () => transport, changed: () => {}, intervalMs: 5, historyRead,
      submit: async command => {
        commands.push(command);
        const messageId = `native-${command.id}`;
        const result: CommandResult = { commandId: command.id, sessionId: command.sessionId, generation: command.generation,
          status: outcome, ...(outcome === "accepted" ? { messageId } : {}) };
        store.addCommand(command, result);
        onSubmit?.(command, messageId);
        return result;
      } });
    connectors.push(connector);
    return connector;
  };
  const connector = createConnector();
  t.after(async () => {
    for (const close of services) await close();
    await Promise.all(connectors.map(item => item.close()));
    store.close(); await rm(home, { recursive: true, force: true });
  });
  const emit = (target: Session, type: string, data: Record<string, unknown>, id = randomUUID() as string) => {
    events.push({ sequence: events.length + 1, event: { id, sessionId: target.id, generation: target.generation,
      timestamp: new Date().toISOString(), type, data } });
  };
  const connect = (target = sessions[0]!) => connector.control({ action: "connect", id: randomUUID(),
    expectedRevision: connector.status().revision, sessionId: target.id, generation: target.generation });
  return { home, store, sessions, transport, commands, connector, createConnector, services, read, events, emit, connect,
    outcome: (value: CommandResult["status"]) => { outcome = value; },
    onSubmit: (callback: (command: Command, messageId: string) => void) => { onSubmit = callback; } };
}

test("Teams forwards one exact prompt and only its public native answer, keeping metadata body-free", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.transport.inbox.push({ cursor: "000", text: "STALE_INPUT" });
  f.onSubmit((_command, messageId) => {
    f.emit(target, "user.message", { content: "PROMPT_BODY", messageId });
    f.emit(target, "assistant.message", { content: "CHILD_PRIVATE", phase: "final", agentId: "child" });
    f.emit(target, "assistant.message", { content: "REASONING_PRIVATE", phase: "analysis" });
    f.emit(target, "tool.execution_complete", { output: "TOOL_PRIVATE", toolCallId: "one" });
    f.emit(target, "assistant.message", { content: "PUBLIC_ANSWER", phase: "final", reasoningText: "PRIVATE_REASONING" });
    f.emit(target, "assistant.turn_end", {});
  });
  f.connect();
  await until(() => f.connector.status().status === "connected");
  assert.equal(f.commands.length, 0);
  f.transport.inbox.push({ cursor: "001", text: "PROMPT_BODY", replyActivityId: "activity-one" });
  await until(() => f.transport.sends.some(item => item.text.includes("PUBLIC_ANSWER")));
  assert.equal(f.commands.length, 1);
  assert.deepEqual({ ...f.commands[0], id: "" }, { id: "", sessionId: target.id, generation: target.generation,
    kind: "prompt", text: "PROMPT_BODY", mode: "immediate" });
  assert.doesNotMatch(JSON.stringify(f.transport.sends), /CHILD_PRIVATE|REASONING_PRIVATE|TOOL_PRIVATE|PRIVATE_REASONING/);
  assert.equal(f.transport.sends.at(-1)?.activityId, "activity-one");
  await f.connector.close();
  const file = join(f.home, "teams-state.json");
  assert.doesNotMatch(await readFile(file, "utf8"), /PROMPT_BODY|PUBLIC_ANSWER|STALE_INPUT/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(f.home), ["teams-state.json"]);
});

test("Teams follows the bound session's display name without reconnecting or changing the native title", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.store.setAnnotations(target.id, { name: "Coordinator", tags: [], revision: 0 });
  await f.connect();
  await until(() => f.connector.status().status === "connected");
  const { revision, title } = f.connector.status();
  assert.equal(title, "Coordinator");
  assert.match(f.transport.sends[0]!.text, /^Connected to Coordinator through erga/);
  f.onSubmit((_command, messageId) => {
    f.store.setAnnotations(target.id, { name: "统筹 Agent", tags: [], revision: 1 });
    f.emit(target, "user.message", { content: "hello", messageId });
    f.emit(target, "assistant.message", { content: "answer", phase: "final" });
    f.emit(target, "assistant.turn_end", {});
  });
  f.transport.inbox.push({ cursor: "001", text: "hello" });
  await until(() => f.transport.sends.length === 2);
  assert.equal(f.transport.sends[1]!.text, "统筹 Agent\n\nanswer");
  assert.equal(f.connector.status().title, "统筹 Agent");
  f.store.setAnnotations(target.id, { name: "", tags: [], revision: 2 });
  assert.equal(f.connector.status().title, target.title);
  assert.equal(f.connector.status().revision, revision);
  assert.equal(f.transport.registrations.length, 1);
});

test("uncertain Teams delivery is never resubmitted, including a duplicate inbox row", async t => {
  const f = await fixture(t);
  f.outcome("delivery_unknown");
  f.connect(); await until(() => f.connector.status().status === "connected");
  const message = { cursor: "001", text: "Do this once", replyActivityId: "reply" };
  f.transport.inbox.push(message);
  await until(() => f.transport.sends.some(item => item.text.includes("Delivery unconfirmed")));
  await until(() => !f.connector.status().busy);
  f.transport.forced = [message];
  await until(() => f.transport.sends.some(item => item.text.includes("already handled")));
  assert.equal(f.commands.length, 1);
});

test("Teams follow-up prompts keep inbox admission order and use Immediate while work is running", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.onSubmit((command, messageId) => {
    f.emit(target, "user.message", { content: command.kind === "prompt" ? command.text : "", messageId });
    if (f.commands.length === 2) {
      f.emit(target, "assistant.message", { content: "LATEST_REPLY", phase: "final" });
      f.emit(target, "assistant.turn_end", {});
    }
  });
  f.connect(); await until(() => f.connector.status().status === "connected");
  f.transport.inbox.push({ cursor: "001", text: "First", replyActivityId: "first" }, { cursor: "002", text: "Follow-up", replyActivityId: "second" });
  await until(() => f.transport.sends.some(item => item.text.includes("LATEST_REPLY")));
  assert.deepEqual(f.commands.map(command => command.kind === "prompt" && [command.text, command.mode]), [["First", "immediate"], ["Follow-up", "immediate"]]);
  assert.equal(f.transport.sends.find(item => item.text.includes("LATEST_REPLY"))?.activityId, "second");
});

test("switching targets stops old reply forwarding, discards old input and preserves running work", async t => {
  const f = await fixture(t), [first, second] = f.sessions as [Session, Session];
  f.connect(); await until(() => f.connector.status().status === "connected");
  f.transport.inbox.push({ cursor: "001", text: "old work" });
  await until(() => f.commands.length === 1);
  f.transport.inbox.push({ cursor: "002", text: "old queued work" });
  f.connect(second);
  await until(() => f.connector.status().status === "connected" && f.connector.status().sessionId === second.id);
  const before = f.transport.sends.length;
  f.emit(first, "user.message", { messageId: `native-${f.commands[0]!.id}`, content: "old work" });
  f.emit(first, "assistant.message", { content: "OLD_ANSWER", phase: "final" });
  f.emit(first, "assistant.turn_end", {});
  f.outcome("delivery_unknown");
  f.transport.inbox.push({ cursor: "003", text: "new work" });
  await until(() => f.commands.length === 2);
  assert.equal(f.commands[1]!.sessionId, second.id);
  assert.equal(f.commands[1]!.kind, "prompt");
  assert.doesNotMatch(JSON.stringify(f.transport.sends.slice(before)), /OLD_ANSWER/);
});

test("Teams rejects stale controls, waits offline, and resumes only the original session's live generation", async t => {
  const f = await fixture(t), first = f.sessions[0]!;
  const previous = f.connector.status().revision;
  await f.connect(); await until(() => f.connector.status().status === "connected");
  await assert.rejects(f.connector.control({ action: "disconnect", id: randomUUID(), expectedRevision: previous, sessionId: first.id }), /changed/);
  await assert.rejects(f.connect({ ...first, generation: "wrong" }), /changed/);
  const connected = f.connector.status();
  f.store.putSession({ ...first, connected: false });
  assert.equal(f.connector.status().status, "connecting");
  assert.match(f.connector.status().error!, /waiting.*original session/i);
  f.transport.inbox.push({ cursor: "001", text: "Resume on the same session" });
  f.store.putSession({ ...f.sessions[1]!, generation: "other-generation" });
  await delay(40);
  assert.equal(f.commands.length, 0);
  f.outcome("delivery_unknown");
  f.store.putSession({ ...first, generation: "replacement" });
  await until(() => f.commands.length === 1);
  assert.equal(f.commands[0]!.sessionId, first.id);
  assert.equal(f.commands[0]!.generation, "replacement");
  assert.notEqual(f.connector.status().revision, connected.revision);
  assert.equal(f.transport.sends.filter(item => item.text.startsWith("Connected to")).length, 1);
});

test("missing Azure login is a connection error, not a connected empty success", async t => {
  const f = await fixture(t);
  f.transport.error = "Run az login on the erga server.";
  f.connect();
  await until(() => f.connector.status().status === "error");
  assert.match(f.connector.status().error!, /az login/);
  assert.equal(f.commands.length, 0);
});

test("Teams check is read-only and direct send bypasses Copilot with durable body-free deduplication", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  assert.deepEqual(await f.connector.health(), { status: "reachable" });
  assert.equal(f.transport.healthCalls, 1);
  assert.equal(f.transport.registrations.length, 0);
  assert.equal(f.transport.sends.length, 0);
  assert.equal(f.connector.status().status, "disconnected");
  f.connect(); await until(() => f.connector.status().status === "connected");
  const query = { id: randomUUID(), expectedRevision: f.connector.status().revision,
    sessionId: target.id, generation: target.generation, text: "/help\nManual Teams message, not a model instruction." };
  await assert.rejects(f.connector.send({ ...query, expectedRevision: randomUUID() }), /expected session/);
  assert.throws(() => f.connector.send({ ...query, text: " ".repeat(2) }));
  const before = f.transport.sends.length;
  const result = await f.connector.send(query);
  assert.equal(result.status, "sent");
  assert.deepEqual(f.transport.sends.at(-1), { text: query.text, activityId: undefined });
  assert.deepEqual(await f.connector.send(query), result);
  assert.equal(f.transport.sends.length, before + 1);
  assert.equal(f.commands.length, 0);
  assert.doesNotMatch(JSON.stringify(f.store.connectionDelivery(query.id)), /Manual Teams message/);
  await assert.rejects(f.connector.send({ ...query, text: "Different message" }), /reused/);
  assert.deepEqual(await f.connector.health(), { status: "reachable", accountMatches: true });
  assert.equal(f.transport.sends.length, before + 1);
});

test("direct Teams send coalesces in-flight IDs and preserves uncertainty across a restarted connector", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.connect(); await until(() => f.connector.status().status === "connected");
  let release!: () => void, sends = 0;
  f.transport.send = async () => { sends++; await new Promise<void>(resolve => { release = resolve; }); throw new Error("Connection lost"); };
  const query = { id: randomUUID(), expectedRevision: f.connector.status().revision,
    sessionId: target.id, generation: target.generation, text: "One message" };
  const first = f.connector.send(query), duplicate = f.connector.send(query);
  assert.equal(first, duplicate);
  await until(() => typeof release === "function");
  assert.equal(f.store.connectionDelivery(query.id)?.receipt.status, "delivery_unknown");
  release();
  const result = await first;
  assert.equal(result.status, "delivery_unknown");
  assert.equal(sends, 1);
  await f.connector.close();
  const next = new TeamsConnector({ home: f.home, store: f.store, transport: () => f.transport, historyRead: f.read,
    changed: () => {}, submit: async () => assert.fail("Manual send became a prompt") });
  try { assert.deepEqual(await next.send(query), result); assert.equal(sends, 1); }
  finally { await next.close(); }
});

test("direct Teams HTTP rejection differs from delivery uncertainty and never retries", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.connect(); await until(() => f.connector.status().status === "connected");
  let sends = 0;
  f.transport.send = async () => { sends++; throw new TeamsError("Chat not linked", false, 409); };
  const query = { id: randomUUID(), expectedRevision: f.connector.status().revision,
    sessionId: target.id, generation: target.generation, text: "One message" };
  assert.equal((await f.connector.send(query)).status, "rejected");
  assert.equal((await f.connector.send(query)).status, "rejected");
  assert.equal(sends, 1);
});

test("switching Teams targets cannot redirect an in-flight manual send", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.connect(); await until(() => f.connector.status().status === "connected");
  let entered = false;
  const original = f.transport.send.bind(f.transport);
  f.transport.send = async (agent, text, activity, signal) => {
    if (text !== "Manual message") return original(agent, text, activity, signal);
    entered = true;
    await delay(5000, undefined, { signal });
  };
  const query = { id: randomUUID(), expectedRevision: f.connector.status().revision,
    sessionId: target.id, generation: target.generation, text: "Manual message" };
  const result = f.connector.send(query);
  await until(() => entered);
  await f.connect(f.sessions[1]);
  assert.equal((await result).status, "delivery_unknown");
  await until(() => f.connector.status().status === "connected");
  assert.equal(f.connector.status().sessionId, f.sessions[1]!.id);
  assert.equal(f.commands.length, 0);
  assert.equal(f.transport.sends.some(item => item.text === "Manual message"), false);
});

test("restoring a changed Azure identity pauses without polling until the original account returns", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.connect(); await until(() => f.connector.status().status === "connected");
  await f.connector.close();
  const metadata = new TeamsStateFile(f.home), state = await metadata.read();
  state.ack = ["old-account-row"];
  await metadata.save(state);
  const nextOid = randomUUID(), acks: string[][] = [], poll = f.transport.poll.bind(f.transport);
  f.transport.identity = async () => ({ oid: nextOid, tenant });
  f.transport.poll = async (...args) => { acks.push([...args[2]]); return poll(...args); };
  f.transport.inbox = [{ cursor: "001", text: "Old pending input" }];
  const next = new TeamsConnector({ home: f.home, store: f.store, transport: () => f.transport, historyRead: f.read,
    changed: () => {}, intervalMs: 5, submit: async () => assert.fail("Old input was replayed") });
  try {
    await next.restore();
    await until(() => next.status().status === "error");
    assert.match(next.status().error!, /account identity/);
    assert.equal(next.status().sessionId, target.id);
    assert.equal(f.transport.registrations.length, 1);
    assert.deepEqual(acks, []);
    f.transport.identity = async () => ({ oid, tenant });
    f.transport.inbox = [];
    await until(() => next.status().status === "connected");
    assert.deepEqual(acks[0], ["old-account-row"]);
    assert.equal(f.transport.registrations[0], f.transport.registrations[1]);
    assert.equal(f.transport.sends.length, 1, "Restoring must not resend its announcement");
    assert.equal(f.commands.length, 0);
  } finally { await next.close(); }
});

test("restart before durable admission preserves the inbox cursor and processes unsent input once", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  await f.connector.close();
  let reading = false, release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const interrupted = f.createConnector(async (...args) => { reading = true; await paused; return f.read(...args); });
  try {
    await interrupted.control({ action: "connect", id: randomUUID(), expectedRevision: interrupted.status().revision,
      sessionId: target.id, generation: target.generation });
    await until(() => interrupted.status().status === "connected");
    f.transport.inbox.push({ cursor: "001", text: "INPUT_NOT_YET_SUBMITTED" });
    await until(() => reading);
    await interrupted.close();
    const state = await new TeamsStateFile(f.home).read();
    assert.equal(state.cursor, "", "An unclaimed message must remain available after restarting");
    assert.deepEqual(state.ack, []);
    assert.equal(f.commands.length, 0);
    f.outcome("delivery_unknown");
    const restored = f.createConnector();
    await restored.restore();
    await until(() => f.transport.sends.some(item => item.text.includes("Delivery unconfirmed")));
    assert.equal(f.commands.length, 1);
    assert.equal(f.commands[0]!.kind === "prompt" && f.commands[0]!.text, "INPUT_NOT_YET_SUBMITTED");
    assert.equal(f.transport.sends.filter(item => item.text.startsWith("Connected to")).length, 1);
  } finally { release(); }
});

test("recovery waits through a transient pre-delivery history failure without dropping new input", async t => {
  const f = await fixture(t);
  await f.connect();
  await until(() => f.connector.status().status === "connected");
  await f.connector.close();
  let unavailable = true, attempts = 0;
  const restored = f.createConnector(async (...args) => {
    attempts++;
    if (unavailable) throw new HistorySourceError("Fixture reader is starting", 504, "history_unavailable");
    return f.read(...args);
  });
  f.transport.inbox.push({ cursor: "001", text: "NEW_OFFLINE_INPUT" });
  await restored.restore();
  await until(() => attempts > 0);
  await until(() => restored.status().status === "error");
  assert.match(restored.status().error!, /waiting.*history/i);
  assert.equal(f.commands.length, 0);
  assert.equal((await new TeamsStateFile(f.home).read()).cursor, "");
  unavailable = false;
  f.outcome("delivery_unknown");
  await until(() => f.transport.sends.some(item => item.text.includes("Delivery unconfirmed")));
  assert.equal(f.commands.length, 1);
  assert.equal(f.commands[0]!.kind === "prompt" && f.commands[0]!.text, "NEW_OFFLINE_INPUT");
  assert.equal(f.transport.sends.filter(item => item.text.startsWith("Connected to")).length, 1);
});

test("restart after a durable command claim never replays it and continues with new offline input", async t => {
  for (const outcome of ["queued", "accepted", "rejected", "delivery_unknown"] as const) {
    await t.test(outcome, async t => {
      const f = await fixture(t);
      f.outcome(outcome);
      f.onSubmit(command => {
        if (command.kind === "prompt" && command.text === "ALREADY_CLAIMED") void f.connector.close();
      });
      await f.connect();
      await until(() => f.connector.status().status === "connected");
      f.transport.inbox.push({ cursor: "001", text: "ALREADY_CLAIMED" });
      await until(() => f.commands.length === 1);
      await f.connector.close();
      const original = f.commands[0]!;
      assert.equal(f.store.command(original.id)?.result.status, outcome);
      const state = await new TeamsStateFile(f.home).read();
      assert.equal(state.cursor, "", "Abort before the checkpoint leaves redelivery to the durable command guard");
      f.transport.inbox.push({ cursor: "002", text: "NEW_DURING_DOWNTIME" });
      f.outcome("delivery_unknown");
      const restored = f.createConnector();
      await restored.restore();
      await until(() => f.transport.sends.some(item => item.text.includes("Delivery unconfirmed")));
      assert.equal(f.commands.length, 2);
      assert.deepEqual(f.commands.map(command => command.kind === "prompt" && command.text), ["ALREADY_CLAIMED", "NEW_DURING_DOWNTIME"]);
      assert.equal(f.store.command(original.id)?.result.status, outcome, "Recovery cannot invent a delivery or completion receipt");
      assert.equal(f.transport.sends.filter(item => item.text.startsWith("Connected to")).length, 1);
      assert.doesNotMatch(await readFile(join(f.home, "teams-state.json"), "utf8"), /ALREADY_CLAIMED|NEW_DURING_DOWNTIME/);
    });
  }
});

test("Teams reply tracking stops at another root input rather than leaking its answer", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.emit(target, "user.message", { messageId: "ours", content: "ours" });
  f.emit(target, "user.message", { messageId: "other", content: "private local input" });
  f.emit(target, "assistant.message", { content: "UNRELATED_ANSWER", phase: "final" });
  f.emit(target, "assistant.turn_end", {});
  const reply = await teamsReply({ read: f.read, session: () => target, messageId: "ours", head: { cursor: 0, epoch: "teams-epoch" },
    signal: new AbortController().signal, waiting: async () => {}, intervalMs: 1 });
  assert.match(reply, /Another input/); assert.doesNotMatch(reply, /UNRELATED_ANSWER/);
});

test("Teams reads actual native final_answer records across tool turns without waiting for filtered turn_end events", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-teams-native-")), nativeSessionId = randomUUID();
  const directory = join(home, "session-state", nativeSessionId), path = join(directory, "events.jsonl");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const native = (type: string, data: Record<string, unknown>, agentId?: string) => ({
    id: randomUUID(), timestamp: new Date().toISOString(), type, data, ...(agentId ? { agentId } : {}),
  });
  await writeFile(path, JSON.stringify(native("session.start", {})) + "\n", { mode: 0o600 });
  const target = session(nativeSessionId), reader = new NativeHistoryReader({ copilotHome: home });
  t.after(async () => { reader.close(); await rm(home, { recursive: true, force: true }); });
  const signal = new AbortController().signal, read: HistoryRead = (session, query) => reader.read(session, query);
  const head = await teamsHistoryHead(read, target, signal), messageId = randomUUID();
  assert.ok(head);
  const answer = "Recorded final response. ".repeat(120);
  await appendFile(path, [
    native("user.message", { content: "Question from Teams", messageId, turnId: "0" }),
    native("assistant.turn_start", { turnId: "0" }),
    native("assistant.message", { content: "COMMENTARY_NOT_A_REPLY", phase: "commentary", turnId: "0" }),
    native("tool.execution_start", { toolCallId: "tool", toolName: "view" }),
    native("tool.execution_complete", { toolCallId: "tool", success: true }),
    native("assistant.turn_end", { turnId: "0" }),
    native("assistant.turn_start", { turnId: "1" }),
    native("assistant.message", { content: "PRIVATE_REASONING", phase: "analysis", turnId: "1" }),
    native("assistant.message", { content: "CHILD_ANSWER", phase: "final_answer", turnId: "1" }, "child"),
    native("assistant.message", { content: "NESTED_ANSWER", phase: "final_answer", parentToolCallId: "child-tool" }),
    native("assistant.message", { content: answer, phase: "final_answer", turnId: "3" }),
    native("assistant.turn_end", { turnId: "3" }),
  ].map(event => JSON.stringify(event) + "\n").join(""));
  const source = await readFile(path, "utf8");
  const projected = await read(target, { operation: "history", options: { after: head.cursor, limit: 64, compact: true } });
  assert.ok(!(projected.data as HistoryPage).events.some(item => item.event.type === "assistant.turn_end"));
  const result = await teamsReply({ read, session: () => target, messageId, head, signal, waiting: async () => {},
    intervalMs: 1, timeoutMs: 200 });
  assert.equal(result, answer);
  assert.equal(await readFile(path, "utf8"), source);
});

test("Teams submits the first prompt before a new session creates its journal and matches only its native reply", async t => {
  const f = await fixture(t), nativeSessionId = randomUUID(), target = session(nativeSessionId);
  f.store.putSession(target);
  const home = join(f.home, "native"), directory = join(home, "session-state", nativeSessionId), path = join(directory, "events.jsonl");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const reader = new NativeHistoryReader({ copilotHome: home });
  const read: HistoryRead = (session, query) => reader.read(session, query);
  assert.equal(await teamsHistoryHead(read, target, new AbortController().signal), null);
  let submissions = 0, write: Promise<void> | undefined;
  const native = (type: string, data: Record<string, unknown>) => ({ id: randomUUID(), timestamp: new Date().toISOString(), type, data });
  const connector = new TeamsConnector({ home: f.home, store: f.store, historyRead: read, transport: () => f.transport,
    changed: () => {}, intervalMs: 5, submit: async command => {
      submissions++;
      await assert.rejects(readFile(path), { code: "ENOENT" });
      const messageId = randomUUID();
      const result: CommandResult = { commandId: command.id, sessionId: command.sessionId, generation: command.generation, status: "accepted", messageId };
      f.store.addCommand(command, result);
      write = delay(40).then(() => writeFile(path, [
        native("user.message", { content: "UNRELATED_INPUT", messageId: randomUUID() }),
        native("assistant.message", { content: "UNRELATED_REPLY", phase: "final_answer" }),
        native("user.message", { content: "First Teams input", messageId }),
        native("assistant.message", { content: "New session answer", phase: "final_answer" }),
      ].map(event => JSON.stringify(event) + "\n").join(""), { mode: 0o600 }));
      return result;
    } });
  try {
    connector.control({ action: "connect", id: randomUUID(), expectedRevision: connector.status().revision,
      sessionId: target.id, generation: target.generation });
    await until(() => connector.status().status === "connected");
    f.transport.inbox.push({ cursor: "001", text: "First Teams input", replyActivityId: "first-message" });
    await until(() => f.transport.sends.some(item => item.activityId === "first-message" && item.text.includes("New session answer")));
    assert.equal(submissions, 1);
    assert.doesNotMatch(JSON.stringify(f.transport.sends), /UNRELATED_|could not be confirmed/);
    await until(() => !connector.status().busy);
  } finally { await connector.close(); await write; reader.close(); }
});

test("unavailable history is not mistaken for an uninitialized journal", async () => {
  const target = session(), signal = new AbortController().signal;
  for (const code of ["history_unavailable", "history_changed", "history_busy"] as const) {
    const read: HistoryRead = async () => { throw new HistorySourceError("Not a missing journal", 502, code); };
    await assert.rejects(teamsHistoryHead(read, target, signal), error => error instanceof HistorySourceError && error.code === code);
  }
});

test("post-delivery history reads retry temporary failures and rematch the input after an epoch change", async t => {
  const f = await fixture(t), target = f.sessions[0]!, signal = new AbortController().signal;
  f.emit(target, "user.message", { messageId: "ours" });
  let attempts = 0;
  const read: HistoryRead = async (session, query) => {
    attempts++;
    if (attempts === 1) throw new HistorySourceError("No journal yet", 502, "history_missing");
    if (attempts === 3) f.emit(target, "assistant.message", { content: "Recovered after source restart", phase: "final_answer" });
    const result = await f.read(session, query);
    return { ...result, historyEpoch: attempts === 2 ? "first" : "rotated" };
  };
  assert.equal(await teamsReply({ read, session: () => target, messageId: "ours", head: null,
    signal, waiting: async () => {}, intervalMs: 1, timeoutMs: 2000 }), "Recovered after source restart");
  assert.equal(attempts, 4);
  const unavailable: HistoryRead = async () => { throw new HistorySourceError("Unreadable", 502); };
  assert.match(await teamsReply({ read: unavailable, session: () => target, messageId: "ours", head: null,
    signal, waiting: async () => {}, intervalMs: 1, timeoutMs: 10 }), /Input was accepted.*could not be read yet/);
  const missing: HistoryRead = async () => { throw new HistorySourceError("No journal yet", 502, "history_missing"); };
  assert.match(await teamsReply({ read: missing, session: () => target, messageId: "ours",
    head: { cursor: 0, epoch: "previous" }, signal, waiting: async () => {}, intervalMs: 1, timeoutMs: 10 }), /native history file was not found/);
  assert.match(await teamsReply({ read: missing, session: () => target, messageId: "ours", head: null,
    signal, waiting: async () => {}, intervalMs: 1, timeoutMs: 10 }), /native history file was not found/);
  await assert.rejects(teamsReply({ read: async () => { throw new HistorySourceError("Forbidden", 403); },
    session: () => target, messageId: "ours", head: null, signal, waiting: async () => {}, intervalMs: 1 }), /Forbidden/);
});

test("legacy unphased replies finish at a recorded root session idle event", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.emit(target, "user.message", { messageId: "ours", turnId: "0" });
  f.emit(target, "assistant.message", { content: "Legacy answer", turnId: "2" });
  f.emit(target, "session.idle", { aborted: false });
  assert.equal(await teamsReply({ read: f.read, session: () => target, messageId: "ours",
    head: { cursor: 0, epoch: "teams-epoch" }, signal: new AbortController().signal,
    waiting: async () => {}, intervalMs: 1, timeoutMs: 30 }), "Legacy answer");
});

test("epoch recovery cannot forward an unrelated reply when the delivered input is absent from the new source", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.emit(target, "user.message", { messageId: "ours" });
  f.emit(target, "assistant.message", { content: "UNRELATED_AFTER_ROTATION", phase: "final_answer" });
  let calls = 0;
  const read: HistoryRead = async (session, query) => {
    assert.equal(query.operation, "history");
    if (query.operation !== "history") throw new Error("Unexpected detail read");
    calls++;
    if (calls === 2) throw new HistorySourceError("Reader restarted", 409, "history_changed");
    const reply = await f.read(session, calls === 1 ? { ...query, options: { ...query.options, limit: 1 } } : query);
    if (calls > 2) {
      const page = reply.data as HistoryPage;
      page.events = page.events.map(entry => entry.event.type !== "user.message" ? entry :
        { ...entry, event: { ...entry.event, id: "another-input", data: { messageId: "not-ours" } } });
      return { historyEpoch: "new-epoch", data: page };
    }
    return reply;
  };
  const answer = await teamsReply({ read, session: () => target, messageId: "ours",
    head: { cursor: 0, epoch: "teams-epoch" }, signal: new AbortController().signal,
    waiting: async () => {}, intervalMs: 1, timeoutMs: 100 });
  assert.ok(calls >= 3);
  assert.doesNotMatch(answer, /UNRELATED_AFTER_ROTATION/);
  assert.match(answer, /Input was accepted/);
});

test("a failed body read retries its page without retaining a partial input match", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.emit(target, "user.message", { messageId: "earlier" });
  f.emit(target, "assistant.message", { content: "UNRELATED_EARLIER_REPLY", phase: "final_answer" });
  f.emit(target, "user.message", { messageId: "ours" });
  f.emit(target, "assistant.message", { content: "Recovered full reply", phase: "final_answer", contentTruncated: true });
  let details = 0, pages = 0;
  const read: HistoryRead = async (session, query) => {
    if (query.operation === "event" && ++details === 1) throw new HistorySourceError("RPC timeout", 504);
    if (query.operation === "history") pages++;
    return f.read(session, query);
  };
  const answer = await teamsReply({ read, session: () => target, messageId: "ours",
    head: { cursor: 0, epoch: "teams-epoch" }, signal: new AbortController().signal,
    waiting: async () => {}, intervalMs: 1, timeoutMs: 2000 });
  assert.match(answer, /^Recovered full reply/);
  assert.doesNotMatch(answer, /UNRELATED_|Another input/);
  assert.equal(details, 2);
  assert.equal(pages, 2);
});

test("Teams native paging advances by page cursor until hasMore is false", async t => {
  const f = await fixture(t), target = f.sessions[0]!, cursors: number[] = [];
  f.emit(target, "user.message", { messageId: "ours" });
  f.emit(target, "assistant.message", { content: "FOUND", phase: "final" });
  f.emit(target, "assistant.turn_end", {});
  const read: HistoryRead = async (session, query) => {
    if (query.operation !== "history") return f.read(session, query);
    cursors.push(query.options.after!);
    return f.read(session, { ...query, options: { ...query.options, limit: 1 } });
  };
  assert.equal(await teamsReply({ read, session: () => target, messageId: "ours", head: { cursor: 0, epoch: "teams-epoch" },
    signal: new AbortController().signal, waiting: async () => {}, intervalMs: 1 }), "FOUND");
  assert.deepEqual(cursors, [0, 1, 2]);
});

test("Teams reply hydration reports shortening and rematches the delivered input in a changed native epoch", async t => {
  const f = await fixture(t), target = f.sessions[0]!;
  f.emit(target, "user.message", { messageId: "ours" });
  f.emit(target, "assistant.message", { content: "PUBLIC ".repeat(2000), phase: "final", contentTruncated: true });
  f.emit(target, "assistant.turn_end", {});
  const context = { session: () => target, messageId: "ours", head: { cursor: 0, epoch: "teams-epoch" },
    signal: new AbortController().signal, waiting: async () => {}, intervalMs: 1 };
  const answer = await teamsReply({ ...context, read: f.read });
  assert.ok(answer.length < 7800);
  assert.match(answer, /Reply shortened/);
  assert.equal(await teamsReply({ ...context, read: async (session, query) => ({
    ...await f.read(session, query), historyEpoch: "replaced-epoch",
  }) }), answer);
});

test("Teams transport pins account identity, bounds responses and never follows bearer redirects", async () => {
  let account = oid, calls = 0;
  const credential = async () => `header.${Buffer.from(JSON.stringify({ oid: account, tid: tenant, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.signature`;
  const request: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(new URL(String(url)).origin, "https://omrharness-teams-bridge.azurewebsites.net");
    assert.equal(init?.redirect, "error");
    assert.match(String((init?.headers as Record<string, string>).authorization), /^Bearer /);
    return new Response(JSON.stringify({ ok: true, secret: "NEVER_EXPOSE" }), { status: calls === 1 ? 200 : 401 });
  };
  const client = new TeamsClient(credential, request), signal = new AbortController().signal;
  await client.register("abr-fixture", signal);
  await assert.rejects(client.poll("abr-fixture", "", [], 0, signal), error => error instanceof Error && !error.message.includes("NEVER_EXPOSE"));
  account = randomUUID();
  await assert.rejects(client.identity(signal), /account changed/);
  assert.equal(calls, 2);
  const bounded = new TeamsClient(credential, async () => new Response(" ".repeat(256 * 1024 + 1)));
  await assert.rejects(bounded.poll("abr-fixture", "", [], 0, signal), /size limit/);
});

test("Teams registration conflicts stay paused until an explicit reconnect", async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.transport.register = async () => {
    if (++attempts === 1) throw new TeamsError("registration conflict", false, 409);
  };
  await f.connect();
  await until(() => f.connector.status().status === "error");
  await delay(50);
  assert.equal(attempts, 1);
  await f.connect();
  await until(() => f.connector.status().status === "connected");
  assert.equal(attempts, 2);
});

test("Teams does not count empty JSON acknowledgements as sent", async () => {
  const token = `header.${Buffer.from(JSON.stringify({ oid, tid: tenant, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.signature`;
  const responses = ["null", "{}", "[]", '{"ok":true}'];
  const client = new TeamsClient(async () => token, async () => new Response(responses.shift()));
  const send = () => client.send("fixture", "check", undefined, new AbortController().signal);
  for (let i = 0; i < 3; i++) await assert.rejects(send(), /not confirmed/);
  await send();
});

test("Teams conflicts identify the failed operation without leaking upstream error bodies or retrying", async () => {
  const token = `header.${Buffer.from(JSON.stringify({ oid, tid: tenant, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.signature`;
  let detail = JSON.stringify({ error: `No conversation reference found for PRIVATE_USER; token=${token}` }), calls = 0;
  const client = new TeamsClient(async () => token, async () => {
    calls++;
    return new Response(detail, { status: 409, headers: { "content-type": "application/json" } });
  });
  const signal = new AbortController().signal;
  await assert.rejects(client.send("fixture", "check", undefined, signal), error => {
    assert.ok(error instanceof TeamsError);
    assert.match(error.message, /chat is not linked.*1:1 message.*selected Azure account/);
    assert.doesNotMatch(error.message, /PRIVATE_USER|signature/);
    assert.equal(error.retryable, false);
    return true;
  });
  detail = JSON.stringify({ error: "PRIVATE_UNKNOWN_REASON" });
  await assert.rejects(client.register("fixture", signal), /registration conflict \(HTTP 409\)/);
  await assert.rejects(client.poll("fixture", "", [], 0, signal), /inbox read conflict \(HTTP 409\)/);
  detail = " ".repeat(8193);
  await assert.rejects(client.send("fixture", "check", undefined, signal), /reply delivery conflict \(HTTP 409\)/);
  assert.equal(calls, 4);
});

test("Azure account inspection deduplicates subscriptions, marks the active user and excludes credential fields", async () => {
  const reader = new TeamsAccountReader(async () => [
    { name: "other@example.com", type: "user", current: false, token: "NEVER_EXPOSE" },
    { name: "person@example.com", type: "user", current: false },
    { name: "person@example.com", type: "user", current: true, subscriptionSecret: "PRIVATE_SUBSCRIPTION" },
    { name: "automation-app", type: "servicePrincipal", current: false },
  ]);
  assert.deepEqual(await reader.read(), { status: "user", accounts: [
    { name: "person@example.com", type: "user", current: true },
    { name: "automation-app", type: "service", current: false },
    { name: "other@example.com", type: "user", current: false },
  ] });
  reader.close();
});

test("Azure account inspection distinguishes no cached account, service login and failed inspection", async () => {
  let source: unknown = [];
  const reader = new TeamsAccountReader(async () => source);
  assert.deepEqual(await reader.read(), { status: "signed_out", accounts: [] });
  source = [{ name: "automation", type: "servicePrincipal", current: true }, { name: "person@example.com", type: "user", current: false }];
  assert.equal((await reader.read()).status, "no_user");
  source = [{ name: "invalid\naccount", type: "user", current: true }];
  assert.equal((await reader.read()).status, "unavailable");
  source = Array.from({ length: 33 }, (_, index) => ({ name: `person-${index}@example.com`, type: "user", current: index === 0 }));
  assert.match((await reader.read()).error!, /Too many/);
  reader.close();
  const failed = new TeamsAccountReader(async () => { throw new Error("PRIVATE_TOKEN"); });
  const result = await failed.read();
  assert.equal(result.status, "unavailable");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TOKEN/);
  failed.close();
});

test("Azure account inspections share one in-flight request but recheck after it settles", async () => {
  let finish!: (value: unknown) => void, calls = 0;
  const reader = new TeamsAccountReader(async () => { calls++; return new Promise(resolve => { finish = resolve; }); });
  const first = reader.read(), second = reader.read();
  assert.equal(first, second); assert.equal(calls, 1);
  finish([]); await first;
  const next = reader.read(); assert.equal(calls, 2);
  finish([{ name: "person@example.com", type: "user", current: true }]);
  assert.equal((await next).status, "user");
  reader.close();
});

test("non-current account selection separates tenants, hides subscriptions and never substitutes the default", async () => {
  const otherTenant = randomUUID(), activeSubscription = randomUUID(), selectedSubscription = randomUUID();
  let source = [
    { name: "active@example.com", type: "user", current: true, tenant, subscription: activeSubscription },
    { name: "other@example.com", type: "user", current: false, tenant, subscription: selectedSubscription },
    { name: "other@example.com", type: "user", current: false, tenant, subscription: randomUUID() },
    { name: "other@example.com", type: "user", current: false, tenant: otherTenant, subscription: randomUUID() },
  ];
  const reader = new TeamsAccountReader(async () => source);
  const list = await reader.read();
  assert.equal(list.accounts.length, 3);
  assert.doesNotMatch(JSON.stringify(list), new RegExp(`${activeSubscription}|${selectedSubscription}|subscription`));
  const selectedId = list.accounts.find(account => account.name === "other@example.com" && account.tenant === tenant)!.id!;
  const selected = await reader.resolve(selectedId);
  assert.equal(selected.name, "other@example.com");
  assert.equal(selected.tenant, tenant);
  source = source.map(item => ({ ...item, current: item.tenant === otherTenant }));
  await reader.validate(selected);
  assert.equal((await reader.resolve(selectedId)).id, selectedId);
  source = source.filter(item => !(item.name === selected.name && item.tenant === selected.tenant));
  await assert.rejects(reader.resolve(selectedId), /no longer available/);
  await assert.rejects(reader.validate(selected), /changed or was removed/);
  reader.close();
});

test("selected credentials keep their subscription through active-account changes and renewal", { skip: process.platform === "win32" }, async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-teams-account-cli-")), executable = join(home, "az"), log = join(home, "calls.jsonl");
  const oldPath = process.env.PATH;
  const account: TeamsAccountSelection = { id: "c".repeat(64), name: "other@example.com", tenant, subscription: randomUUID() };
  await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+"\\n");
if (args[0] !== "account" || args[1] !== "get-access-token" || args[args.indexOf("--subscription")+1] !== ${JSON.stringify(account.subscription)}) process.exit(1);
console.log("header."+Buffer.from(JSON.stringify({oid:${JSON.stringify(oid)},tid:${JSON.stringify(tenant)},unique_name:${JSON.stringify(account.name)},exp:Math.floor(Date.now()/1000)+3600})).toString("base64url")+".signature");
`, { mode: 0o700 });
  process.env.PATH = `${home}${delimiter}${oldPath ?? ""}`;
  t.after(async () => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; await rm(home, { recursive: true, force: true }); });
  let validations = 0, removed = false;
  const client = new TeamsClient(undefined, async () => new Response("{}", { status: 401 }), {
    account, validate: async () => { validations++; if (removed) throw new TeamsError("Selected account removed"); },
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await client.identity(signal), { oid, tenant });
  await assert.rejects(client.health(signal), /authorization failed/);
  assert.deepEqual(await client.identity(signal), { oid, tenant });
  assert.equal(validations, 4);
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line) as string[]);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(args => args[1] === "get-access-token" && args[args.indexOf("--subscription") + 1] === account.subscription));
  await assert.rejects(client.health(signal));
  removed = true;
  await assert.rejects(client.identity(signal), /Selected account removed/);
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 2);
});

test("a credential for the wrong selected tenant or user is never sent to the Teams service", async () => {
  const account: TeamsAccountSelection = { id: "d".repeat(64), name: "other@example.com", tenant, subscription: randomUUID() };
  for (const claims of [
    { oid, tid: randomUUID(), unique_name: account.name },
    { oid, tid: tenant, unique_name: "active@example.com" },
  ]) {
    const client = new TeamsClient(async (_signal, selected) => {
      assert.deepEqual(selected, account);
      return `header.${Buffer.from(JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.signature`;
    }, () => assert.fail("Wrong account must never reach Teams"), { account, validate: async () => {} });
    await assert.rejects(client.register("unused", new AbortController().signal), /different account/);
  }
});

test("connector routes connection and health checks through the explicit account, including after default changes", async t => {
  const f = await fixture(t);
  let source = [
    { name: "active@example.com", type: "user", current: true, tenant, subscription: randomUUID() },
    { name: "other@example.com", type: "user", current: false, tenant, subscription: randomUUID() },
  ];
  const accounts = new TeamsAccountReader(async () => source);
  const selectedId = (await accounts.read()).accounts.find(account => !account.current)!.id!;
  const used: (TeamsAccountSelection | undefined)[] = [];
  const connector = new TeamsConnector({ home: f.home, store: f.store, accounts, historyRead: f.read,
    transport: account => { used.push(account); return f.transport; },
    submit: () => assert.fail("Connecting must not send a model prompt"), changed: () => {}, intervalMs: 5 });
  f.services.push(async () => { await connector.close(); accounts.close(); });
  const target = f.sessions[0]!;
  const query = { action: "connect" as const, id: randomUUID(), expectedRevision: connector.status().revision,
    sessionId: target.id, generation: target.generation, accountId: selectedId };
  connector.control(query);
  await until(() => connector.status().status === "connected");
  assert.equal(connector.status().accountId, selectedId);
  assert.equal(used[0]?.name, "other@example.com");
  await assert.rejects(connector.control({ ...query, accountId: "e".repeat(64) }), /reused/);
  source = source.map(item => ({ ...item, current: !item.current }));
  assert.equal((await connector.health()).accountMatches, true);
  assert.equal(used[1]?.id, selectedId);
  assert.equal(f.transport.registrations.length, 1);
  assert.equal(f.transport.sends.length, 1, "Only the normal connection confirmation is sent");
  connector.control({ action: "connect", id: randomUUID(), expectedRevision: connector.status().revision,
    sessionId: target.id, generation: target.generation, accountId: "e".repeat(64) });
  await until(() => connector.status().status === "error");
  assert.match(connector.status().error!, /no longer available/);
  assert.equal(f.transport.registrations.length, 1, "Invalid account must not fall back to Current");
});

test("Teams HTTP controls enforce browser authentication and same-origin mutations", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-teams-http-")), token = "teams-test-token".repeat(4);
  const transport = new Transport();
  let accountReads = 0;
  const service = await startServer({ host: "127.0.0.1", port: 0, home, token, teamsTransport: () => transport,
    teamsAccountRead: async () => { accountReads++; return [{ name: "person@example.com", type: "user", current: true,
      subscription: machineId, tenant, token: "PRIVATE_TOKEN" }]; } });
  t.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const address = service.server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  const base = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${base}/api/teams`)).status, 401);
  assert.equal((await fetch(`${base}/api/teams/accounts`)).status, 401);
  assert.equal((await fetch(`${base}/api/teams/check`)).status, 401);
  assert.equal((await fetch(`${base}/api/teams/send`, { method: "POST", headers: { origin: base } })).status, 401);
  assert.equal(accountReads, 0);
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: base } });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const snapshot = await (await fetch(`${base}/api/teams`, { headers: { cookie } })).json() as { revision: string };
  assert.equal(accountReads, 0);
  const accounts = await fetch(`${base}/api/teams/accounts`, { headers: { cookie } });
  assert.equal(accounts.status, 200);
  assert.equal(accounts.headers.get("cache-control"), "no-store");
  const accountList = await accounts.json() as { status: string; accounts: { id: string; name: string; type: string; current: boolean; tenant: string }[] };
  assert.equal(accountList.status, "user");
  assert.deepEqual(accountList.accounts.map(({ id, ...account }) => account), [{ name: "person@example.com", type: "user", current: true, tenant }]);
  assert.match(accountList.accounts[0]!.id, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(accountList), new RegExp(`PRIVATE_TOKEN|${machineId}`));
  assert.equal(accountReads, 1);
  const check = await fetch(`${base}/api/teams/check`, { headers: { cookie } });
  assert.equal(check.status, 200);
  assert.equal((await check.json() as { connection: { status: string } }).connection.status, "disconnected");
  const target = session(); service.store.putSession(target);
  const body = JSON.stringify({ action: "connect", id: randomUUID(), expectedRevision: snapshot.revision, sessionId: target.id, generation: target.generation });
  const rejected = await fetch(`${base}/api/teams`, { method: "POST", headers: { cookie, origin: "https://other.invalid", "content-type": "application/json" }, body });
  assert.equal(rejected.status, 403);
  const accepted = await fetch(`${base}/api/teams`, { method: "POST", headers: { cookie, origin: base, "content-type": "application/json" }, body });
  assert.equal(accepted.status, 200);
  const connected = await accepted.json() as { revision: string };
  const send = { id: randomUUID(), expectedRevision: connected.revision, sessionId: target.id, generation: target.generation, text: "Manual" };
  assert.equal((await fetch(`${base}/api/teams/send`, { method: "POST", headers: { cookie, origin: "https://other.invalid",
    "content-type": "application/json" }, body: JSON.stringify(send) })).status, 403);
  await until(() => transport.sends.length === 1);
  const client = new ErgaClient(base, token);
  const delivered = await client.teamsSend("/help is literal Teams text");
  assert.equal(delivered.status, "sent");
  assert.equal(transport.sends.at(-1)?.text, "/help is literal Teams text");
  assert.equal(transport.sends.at(-1)?.activityId, undefined);
  assert.equal(await service.store.command(delivered.id), undefined);
  assert.equal((await service.store.connectionDelivery(delivered.id))?.receipt.status, "sent");
  const ready = await client.teamsCheck();
  assert.equal(ready.connection.status, "connected");
  assert.equal(ready.service.status, "reachable");
  assert.equal(ready.service.accountMatches, true);
  assert.equal(transport.sends.length, 2);
});
