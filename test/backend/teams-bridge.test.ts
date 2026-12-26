import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { HistorySourceError } from "../../dist/history/history-source.js";
import { HttpError } from "../../dist/shared/service.js";
import { existingCommandAsync, validateTarget } from "../../dist/sessions/commands.js";
import { sessionKey, type Session, type Command, type CommandResult } from "../../dist/protocol.js";
import { BridgeStore, type StoredEvent } from "../../dist/storage/store.js";
import { bridgeConfigSchema, type BridgeRoute } from "../../dist/teams/bridge-config.js";
import { TeamsBridge } from "../../dist/teams/bridge-service.js";
import { ErgaClient } from "../../dist/client.js";
import { startServer } from "../../dist/server.js";
import { initialize } from "../../dist/shared/config.js";

const tenant = randomUUID(), ownerOid = randomUUID(), senderOid = randomUUID(), machineId = randomUUID();
const graph = { ownerOid, tenant, clientId: randomUUID(), port: 8177, allowSend: true };
const bot = { appId: randomUUID(), tenant, port: 8176, secretEnv: "TEST_TEAMS_SECRET" };
function route(id: string, mode: BridgeRoute["mode"]): BridgeRoute {
  return { id, mode, kind: "groupChat", chatId: "19:group@thread.v2", tenant, ownerOid, senders: [senderOid],
    sessionId: sessionKey(machineId, "extension", id), generation: "v1", trigger: "mention" };
}
const group = route("project", "bot"), owner = route("private", "draft");
const config = { version: 1, routes: [group, owner], bot, graph };
function session(route: BridgeRoute): Session {
  return { id: route.sessionId, nativeSessionId: route.id, adapter: "extension", generation: route.generation, machineId,
    cwd: "/workspace", connected: true, title: route.id, activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { prompt: true, read: true, interrupt: true, terminal: false,
      input: { modes: ["immediate"], defaultMode: "immediate", slashCommands: [] } } };
}

test("bridge config separates owner, bot, private and team session identities", () => {
  assert.ok(bridgeConfigSchema.safeParse(config).success);
  for (const invalid of [
    { ...owner, sessionId: group.sessionId }, { ...owner, ownerOid: senderOid },
    { ...owner, trigger: "all" }, { ...owner, id: group.id }, { ...owner, tenant: randomUUID() },
    { ...owner, mode: "bot" }, { ...owner, chatId: "other", mode: "bot", kind: "personal" },
  ]) assert.equal(bridgeConfigSchema.safeParse({ ...config, routes: [group, invalid] }).success, false);
});

async function fixture(t: TestContext, database = ":memory:", busy = false, botOnly = false) {
  const store = new BridgeStore(database, { history: false });
  for (const route of config.routes) store.putSession(session(route));
  const events: StoredEvent[] = [], commands: Command[] = [], sends: string[] = [];
  let interrupted = false, uncertain = false, bound = false, disconnect = false, disconnectBeforeClaim = false;
  const bridge = new TeamsBridge(bridgeConfigSchema.parse(botOnly ? { version: 1, bot, routes: [group] } : config), {
    store, agencyBound: () => bound,
    async submit(command) {
      await existingCommandAsync(store, command);
      if (disconnectBeforeClaim) {
        disconnectBeforeClaim = false;
        store.putSession({ ...session(group), connected: false });
      }
      validateTarget(store, command);
      const messageId = randomUUID();
      commands.push(command);
      const result: CommandResult = { sessionId: command.sessionId, generation: command.generation, commandId: command.id,
        status: "accepted", messageId };
      store.addCommand(command, result);
      function emit(type: string, data: Record<string, unknown>) {
        events.push({ sequence: events.length + 1, event: { sessionId: command.sessionId, generation: command.generation,
          timestamp: new Date().toISOString(), id: randomUUID(), type, data } });
      }
      emit("user.message", { messageId, content: "incoming" });
      if (interrupted) emit("user.message", { messageId: "other", content: "different input" });
      emit("assistant.message", { content: "final text", phase: "final_answer" });
      return result;
    },
    async historyRead(target, query) {
      if (query.operation !== "history") throw new Error("Unexpected request");
      if (busy) throw new HistorySourceError("Prepare later", 429, "history_busy");
      if (disconnect) {
        disconnect = false;
        store.putSession({ ...target, connected: false });
      }
      const available = events.filter(row => row.event.sessionId === target.id);
      const rows = available.filter(row => row.sequence > (query.options.after ?? 0));
      const selected = query.options.tail ? rows.slice(-1) : rows;
      return { historyEpoch: "native", data: { events: selected,
        cursor: rows.at(-1)?.sequence ?? 0, highWatermark: available.at(-1)?.sequence ?? 0,
        oldestCursor: selected[0]?.sequence ?? null, hasEarlier: false, hasMore: false } };
    },
  });
  const adapter = (identity: string) => ({ async start() {}, async close() {},
    async send(id: string, text: string) {
      sends.push(`${identity}/${id}/${text}`);
      if (uncertain) throw new Error("Unknown outcome");
    } });
  if (botOnly) await bridge.start({ bot: adapter("bot") });
  else await bridge.start({ bot: adapter("bot"), graph: { ...adapter("owner"), async history() { return []; },
    async hydrate(routeId, messageId) {
      if (messageId === "gone") throw new HttpError(404, "Deleted");
      return { routeId, messageId, text: "mention", senderOid, occurredAt: new Date().toISOString() };
    } } });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await bridge.close(); store.close();
  }
  t.after(close);
  return { bridge, store, commands, sends, revision: bridge.revision, close,
    disconnectDuringRead() { disconnect = true; },
    disconnectBeforeClaim() { disconnectBeforeClaim = true; },
    interrupt() { interrupted = true; }, fail() { uncertain = true; }, reserve() { bound = true; },
    async settle() {
      for (let i = 0; i < 300 && bridge.delivering; ++i) await delay(5);
      assert.equal(bridge.delivering, false);
    } };
}

test("bridge deduplicates the same input, isolates roles and only publishes matching final replies", async t => {
  const f = await fixture(t), { bridge } = f;
  const event = { routeId: group.id, senderOid, messageId: "1", text: "What's new?", occurredAt: new Date().toISOString() };
  await bridge.ingest({ ...event, senderOid: randomUUID() });
  await bridge.ingest({ ...event, text: " /model" });
  assert.equal(f.commands.length, 0);
  await Promise.all([bridge.ingest(event), bridge.ingest(event), bridge.ingest({ ...event, routeId: owner.id })]);
  await f.settle();
  assert.deepEqual(f.commands.map(item => item.sessionId).sort(), [owner.sessionId, group.sessionId].sort());
  assert.deepEqual(f.sends, ["bot/project/final text"]);
  const drafts = await bridge.request({ action: "drafts" });
  assert.ok(drafts.action === "drafts" && drafts.drafts.length === 1);
  assert.equal(drafts.drafts[0]?.text, "final text");
  f.interrupt();
  await bridge.ingest({ ...event, messageId: "2" });
  await f.settle();
  assert.equal(f.commands.length, 3);
  assert.equal(f.sends.length, 1);
  f.reserve();
  await assert.rejects(bridge.ingest({ ...event, messageId: "3" }), /Agency/);
  bridge.remove(group.id);
  await assert.rejects(bridge.ingest(event), /inactive/);
});

test("busy history preserves committed Bot work and Graph IDs across restart, coalescing duplicates before capacity", async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-bridge-recovery-"));
  const path = join(home, "bridge.sqlite");
  const first = await fixture(t, path, true);
  const event = { routeId: group.id, senderOid, messageId: "original", text: "incoming", occurredAt: new Date().toISOString() };
  await Promise.all(Array.from({ length: 80 }, () => first.bridge.ingest(event)));
  await first.bridge.notify(owner.id, "notice");
  assert.equal(first.store.pendingTeams().length, 2);
  assert.equal(first.store.pendingTeams().find(item => item.routeId === owner.id)?.event, undefined);
  assert.equal(first.commands.length, 0);
  await first.close();
  const restored = await fixture(t, path);
  await restored.settle();
  assert.equal(restored.commands.length, 2);
  assert.deepEqual(restored.sends, ["bot/project/final text"]);
  assert.deepEqual(restored.store.pendingTeams(), []);
  await restored.bridge.ingest(event);
  await restored.bridge.notify(owner.id, "notice");
  await restored.settle();
  assert.equal(restored.commands.length, 2);
  await restored.close();
  await rm(home, { recursive: true, force: true });
});

test("Bot-only restart recovers a message disconnected during preparation", async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-bot-only-"));
  const path = join(home, "bridge.sqlite");
  const first = await fixture(t, path, false, true);
  first.disconnectDuringRead();
  await first.bridge.ingest({ routeId: group.id, senderOid, messageId: "1", occurredAt: new Date().toISOString(), text: "hello" });
  await delay(10);
  assert.equal(first.store.getSession(group.sessionId)?.connected, false);
  assert.equal(first.store.pendingTeams().length, 1);
  await first.close();
  const next = await fixture(t, path, false, true);
  await next.settle();
  assert.deepEqual(next.sends, ["bot/project/final text"]);
  await next.close();
  await rm(home, { recursive: true, force: true });
});

test("redelivery after a lost commit acknowledgement uses the original pending text", async t => {
  const f = await fixture(t);
  const enqueue = f.store.enqueueTeams.bind(f.store);
  t.mock.method(f.store, "enqueueTeams", (item: Parameters<typeof enqueue>[0]) => {
    enqueue(item);
    throw new Error("timeout");
  }, { times: 1 });
  const input = { routeId: group.id, senderOid, messageId: "1", occurredAt: new Date().toISOString(), text: "original" };
  await assert.rejects(f.bridge.ingest(input), /timeout/);
  await f.bridge.ingest({ ...input, text: "redelivery" });
  await f.settle();
  assert.equal(f.commands.length, 1);
  assert.ok(f.commands[0]?.kind === "prompt" && f.commands[0].text === "original");
});

test("disconnect after receipt lookup but before a durable claim resumes the same command once", async t => {
  const f = await fixture(t);
  f.disconnectBeforeClaim();
  await f.bridge.ingest({ routeId: group.id, senderOid, messageId: "123", occurredAt: new Date().toISOString(), text: "hello" });
  await delay(10);
  assert.equal(f.store.getSession(group.sessionId)?.connected, false);
  const [pending] = f.store.pendingTeams();
  assert.ok(pending);
  assert.equal(f.store.commandReceipt(pending.id), undefined);
  f.store.putSession(session(group));
  await f.settle();
  assert.deepEqual(f.commands.map(input => input.id), [pending.id]);
  assert.deepEqual(f.sends, ["bot/project/final text"]);
});

test("a missing Graph message does not block later mentions", async t => {
  const f = await fixture(t);
  await f.bridge.notify(owner.id, "gone");
  await f.bridge.notify(owner.id, "present");
  await f.settle();
  assert.equal(f.commands.length, 1);
  assert.deepEqual(f.store.pendingTeams(), []);
  const reply = await f.bridge.request({ action: "drafts" });
  assert.ok(reply.action === "drafts" && reply.drafts.length === 1);
});

test("draft decisions bind the exact destination once and never fall back after uncertain delivery", async t => {
  const f = await fixture(t), { bridge, revision } = f;
  const input = { routeId: owner.id, text: "owner text", revision };
  await assert.rejects(bridge.request({ action: "send", ...input, id: randomUUID() }), /draft approval/);
  const result = await bridge.request({ action: "draft", ...input });
  assert.ok(result.action === "draft");
  const decision = { action: "approve" as const, id: result.draft.id, revision };
  await assert.rejects(bridge.request({ ...decision, revision: randomUUID() }), /changed/);
  assert.equal(f.sends.length, 0);
  f.fail();
  const attempts = await Promise.allSettled([bridge.request(decision), bridge.request(decision)]);
  assert.equal(attempts.filter(item => item.status === "fulfilled").length, 1);
  const receipt = await bridge.request({ action: "receipt", id: decision.id });
  assert.ok(receipt.action === "receipt" && receipt.receipt.status === "delivery_unknown");
  await assert.rejects(bridge.request(decision), /consumed/);
  assert.deepEqual(f.sends, ["owner/private/owner text"]);
  const next = await bridge.request({ action: "draft", ...input });
  assert.ok(next.action === "draft");
  f.store.putSession({ ...session(owner), generation: "replaced" });
  await assert.rejects(bridge.request({ ...decision, id: next.draft.id }), /changed/);
  assert.equal(f.sends.length, 1);
});

test("expired owner drafts cannot be approved and Bot receipts survive duplicate sends", async t => {
  const f = await fixture(t), { bridge, revision } = f;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const reply = await bridge.request({ action: "draft", routeId: owner.id, revision, text: "private" });
  assert.ok(reply.action === "draft");
  t.mock.timers.tick(15 * 60_000);
  await assert.rejects(bridge.request({ action: "approve", id: reply.draft.id, revision }), /expired/);
  const input = { action: "send" as const, id: randomUUID(), routeId: group.id, revision, text: "announcement" };
  const result = await bridge.request(input);
  assert.deepEqual(await bridge.request(input), result);
  await assert.rejects(bridge.request({ ...input, text: "edited" }), /already used/);
  assert.deepEqual(f.sends, ["bot/project/announcement"]);
});

test("authenticated CLI can review and reject a private draft without Graph credentials or a live chat", async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-bridge-"));
  const local = await initialize(home);
  await writeFile(join(home, "teams-bridge.json"), JSON.stringify({ version: 1, routes: [owner],
    graph: { ...graph, allowSend: false } }), { mode: 0o600 });
  const service = await startServer({ home, host: "127.0.0.1", port: 0, token: local.server.token });
  t.after(async () => { await service.close(); await rm(home, { force: true, recursive: true }); });
  const address = service.server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const client = new ErgaClient(base, local.server.token);
  const endpoint = `${base}/api/teams/bridge`;
  assert.equal((await fetch(endpoint, { method: "POST", headers: { origin: "https://other.example" } })).status, 403);
  assert.equal((await fetch(endpoint, { method: "POST", headers: { origin: base } })).status, 401);
  service.store.putSession(session(owner));
  await service.store.flush();
  const status = await client.teamsBridge({ action: "status" });
  assert.ok(status.action === "status" && status.routes[0]?.connected);
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("../../dist/cli.js", import.meta.url)), "conn", "--server", base, "teams", "bridge", ...args, "--json"],
    { env: { ...process.env, ERGA_HOME: home, ERGA_SERVER_TOKEN: local.server.token }, timeout: 10000 })).stdout);
  const { draft } = await cli("draft", owner.id, "review me", "--revision", status.revision);
  assert.equal((await cli("drafts")).drafts[0].text, "review me");
  await assert.rejects(client.teamsBridge({ action: "approve", id: draft.id, revision: status.revision }), /disabled/);
  await cli("reject", draft.id, "--revision", status.revision);
  assert.deepEqual(await cli("drafts"), { action: "drafts", drafts: [] });
});
