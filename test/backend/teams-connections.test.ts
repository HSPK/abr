import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { chmod, mkdtemp, rm, stat, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TeamsConnections } from "../../dist/teams/teams-connections.js";
import { TeamsAccountReader } from "../../dist/teams/teams-accounts.js";
import { TeamsStateFile } from "../../dist/teams/teams-state.js";
import { TeamsError, type TeamsMessage, type TeamsTransport } from "../../dist/teams/teams-client.js";
import { BridgeStore } from "../../dist/storage/store.js";
import { sessionKey, type Session, type Command } from "../../dist/protocol.js";
import { startServer } from "../../dist/server.js";
import { ErgaClient } from "../../dist/client.js";
import { connectionsSchema } from "../../dist/protocol/teams-protocol.js";

class Transport implements TeamsTransport {
  readonly oid = randomUUID();
  readonly tenant = randomUUID();
  readonly agents: string[] = [];
  readonly sends: string[] = [];
  inbox: TeamsMessage[] = [];
  error = "";
  async health() { if (this.error) throw new TeamsError(this.error); }
  async identity() { await this.health(); return { oid: this.oid, tenant: this.tenant }; }
  async register(agent: string) { this.agents.push(agent); }
  async poll(_agent: string, since: string, ack: string[], wait: number, signal: AbortSignal) {
    signal.throwIfAborted();
    this.inbox = this.inbox.filter(message => !ack.includes(message.cursor));
    const messages = this.inbox.filter(message => message.cursor > since);
    if (!messages.length && wait) await delay(5, undefined, { signal });
    return messages;
  }
  async send(_agent: string, text: string, _activity: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted(); this.sends.push(text);
  }
}
async function until(predicate: () => boolean | Promise<boolean>) {
  for (let count = 0; count < 300; count++) { if (await predicate()) return; await delay(10); }
  assert.fail("Teams connections did not settle");
}
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "abr-teams-accounts-")), store = new BridgeStore(":memory:", { history: false });
  const services: (() => Promise<void>)[] = [];
  const machineId = randomUUID(), commands: Command[] = [];
  const sessions: Session[] = ["one", "two"].map(name => ({
    id: sessionKey(machineId, "extension", name), machineId, adapter: "extension", nativeSessionId: name, title: name,
    generation: "generation-1", cwd: "/workspace", pid: 123, connected: true, activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: false, terminal: false,
      input: { modes: ["immediate"], defaultMode: "immediate", slashCommands: [] } },
  }));
  for (const session of sessions) store.putSession(session);
  const source = [0, 1].map(index => ({ name: "person@example.com", type: "user", current: index === 0,
    tenant: randomUUID(), subscription: randomUUID() }));
  const accounts = new TeamsAccountReader(async () => source);
  const ids = (await accounts.read()).accounts.map(account => account.id!);
  const transports = ids.map(() => new Transport());
  const createConnector = () => new TeamsConnections({ home, store, accounts, changed: () => {}, intervalMs: 5,
    transport: account => transports[ids.indexOf(account!.id)]!,
    historyRead: async () => ({ historyEpoch: "epoch", data: { events: [], cursor: 0, oldestCursor: null,
      highWatermark: 0, hasEarlier: false, hasMore: false } }),
    submit: async command => {
      commands.push(command);
      return { commandId: command.id, sessionId: command.sessionId, generation: command.generation,
        status: "rejected", error: "Fixture rejection" };
    } });
  const connector = createConnector();
  t.after(async () => {
    for (const close of services) await close();
    await connector.close(); accounts.close(); store.close(); await rm(home, { recursive: true, force: true });
  });
  const connect = (index: number, target = sessions[index]!) => connector.control({
    action: "connect", id: randomUUID(), accountId: ids[index]!, expectedRevision: connector.status(ids[index]).revision,
    sessionId: target.id, generation: target.generation,
  });
  return { home, store, source, accounts, ids, transports, connector, createConnector, sessions, commands, connect, services };
}
test("each Teams account keeps its own target, revision, errors and disconnect control", async t => {
  const f = await fixture(t), [first, second] = f.ids as [string, string];
  await f.connect(0);
  await until(() => f.connector.status(first).status === "connected");
  const original = f.connector.status(first);
  f.transports[1]!.error = "Second account unavailable";
  await f.connect(1);
  await until(() => f.connector.status(second).status === "error");
  assert.deepEqual(f.connector.status(first), original);
  f.transports[1]!.error = "";
  await f.connect(1);
  await until(() => f.connector.status(second).status === "connected");
  const unaffected = f.connector.status(second);
  await f.connect(0, f.sessions[1]);
  await until(() => f.connector.status(first).status === "connected");
  assert.deepEqual(f.connector.status(second), unaffected);
  await assert.rejects(f.connector.control({ action: "disconnect", id: randomUUID(), accountId: first,
    expectedRevision: original.revision, sessionId: original.sessionId! }), /changed/);
  const current = f.connector.status(first), id = randomUUID();
  const query = { action: "disconnect" as const, id, accountId: first, expectedRevision: current.revision, sessionId: current.sessionId! };
  const receipt = await f.connector.control(query);
  assert.deepEqual(await f.connector.control(query), receipt);
  await assert.rejects(f.connector.control({ ...query, accountId: second }), /reused/);
  assert.equal(f.connector.status(first).status, "disconnected");
  assert.equal(f.connector.status(first).accountId, first);
  assert.deepEqual(f.connector.status(second), unaffected);
  assert.equal(f.commands.length, 0);
});
test("simultaneous Teams inboxes isolate equal cursors, command identities and persisted metadata", async t => {
  const f = await fixture(t);
  await Promise.all([f.connect(0), f.connect(1)]);
  await until(() => f.connector.statuses().every(status => status.status === "connected"));
  assert.notEqual(f.transports[0]!.agents[0], f.transports[1]!.agents[0]);
  f.transports[0]!.inbox.push({ cursor: "001", text: "FIRST_ACCOUNT_BODY" });
  f.transports[1]!.inbox.push({ cursor: "001", text: "SECOND_ACCOUNT_BODY" });
  await until(() => f.commands.length === 2);
  assert.notEqual(f.commands[0]!.id, f.commands[1]!.id);
  assert.deepEqual(f.commands.map(command => [command.sessionId, command.kind === "prompt" && command.text]).sort(), [
    [f.sessions[0]!.id, "FIRST_ACCOUNT_BODY"], [f.sessions[1]!.id, "SECOND_ACCOUNT_BODY"],
  ].sort());
  for (const [index, accountId] of f.ids.entries()) {
    const path = join(f.home, `teams-state-${accountId}.json`);
    await until(async () => (await new TeamsStateFile(f.home, accountId).read()).cursor === "001");
    const state = JSON.parse(await readFile(path, "utf8")) as { mailbox: string; cursor: string };
    assert.equal(`abr-${state.mailbox}`, f.transports[index]!.agents[0]);
    assert.equal(state.cursor, "001");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(path, "utf8"), /ACCOUNT_BODY/);
  }
});
test("legacy mailbox migration requires a verified owner and never shares state across accounts", async t => {
  const f = await fixture(t), owner = createHash("sha256").update("verified-owner").digest("hex");
  const legacy = await new TeamsStateFile(f.home).read();
  await new TeamsStateFile(f.home).save({ ...legacy, owner, cursor: "old", ack: ["old"] });
  const wrong = await new TeamsStateFile(f.home, f.ids[1]).read("a".repeat(64));
  const matching = await new TeamsStateFile(f.home, f.ids[0]).read(owner);
  assert.equal(matching.mailbox, legacy.mailbox);
  assert.deepEqual(matching.ack, ["old"]);
  assert.notEqual(wrong.mailbox, legacy.mailbox);
  assert.equal(wrong.cursor, "");
  assert.deepEqual(wrong.ack, []);
});
test("manual delivery receipts cannot replay under a different Teams account", async t => {
  const f = await fixture(t);
  await Promise.all([f.connect(0), f.connect(1)]);
  await until(() => f.connector.statuses().every(status => status.status === "connected"));
  const current = f.connector.status(f.ids[0]);
  const query = { id: randomUUID(), accountId: f.ids[0]!, expectedRevision: current.revision,
    sessionId: current.sessionId!, generation: current.generation!, text: "Account-bound message" };
  const receipt = await f.connector.send(query);
  assert.deepEqual(await f.connector.send(query), receipt);
  await assert.rejects(f.connector.send({ ...query, accountId: f.ids[1]! }), /reused/);
  assert.equal(f.transports[1]!.sends.length, 1);
});
test("connection snapshot and client operations address exact accounts without changing Azure defaults", async t => {
  const f = await fixture(t), token = "fixture-token".repeat(8);
  const server = await startServer({ home: f.home, host: "127.0.0.1", port: 0, token,
    teamsAccountRead: async () => f.source,
    teamsTransport: account => f.transports[f.ids.indexOf(account!.id)]! });
  f.services.push(() => server.close());
  for (const session of f.sessions) server.store.putSession(session);
  const address = server.server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`, headers = { authorization: `Bearer ${token}` }, client = new ErgaClient(base, token);
  assert.equal((await fetch(`${base}/api/connections`)).status, 401);
  const snapshot = connectionsSchema.parse(await (await fetch(`${base}/api/connections`, { headers })).json());
  assert.equal(snapshot.teams.connections.length, 2);
  assert.equal(new Set(snapshot.teams.accounts.accounts.map(account => account.tenant)).size, 2);
  await Promise.all(f.ids.map((id, index) => client.teamsControl("connect", f.sessions[index], id)));
  await until(() => f.transports.every(transport => transport.sends.length === 1));
  await assert.rejects(client.teamsStatus(), /Multiple Teams accounts/);
  await assert.rejects(client.teamsControl("connect", f.sessions[0]), /Multiple Teams accounts/);
  const sent = await client.teamsSend("Only the second account", f.ids[1]);
  assert.equal(sent.status, "sent");
  assert.equal(f.transports[0]!.sends.length, 1);
  assert.equal(f.transports[1]!.sends.at(-1), "Only the second account");
  assert.equal((await client.teamsCheck(f.ids[1])).connection.accountId, f.ids[1]);
  await client.teamsControl("disconnect", undefined, f.ids[0]);
  assert.equal((await client.teamsStatus(f.ids[0])).status, "disconnected");
  assert.equal((await client.teamsStatus(f.ids[1])).status, "connected");
  assert.deepEqual(f.source.map(account => account.current), [true, false]);
});

test("server restarts restore exact Teams bindings, wait for their sessions, and preserve explicit disconnects", async t => {
  const f = await fixture(t), token = "restart-fixture-token".repeat(4);
  let running: Awaited<ReturnType<typeof startServer>> | undefined;
  f.services.push(async () => { await running?.close(); });
  const start = async () => {
    running = await startServer({ home: f.home, host: "127.0.0.1", port: 0, token,
      teamsAccountRead: async () => f.source, teamsIntervalMs: 5,
      teamsTransport: account => f.transports[f.ids.indexOf(account!.id)]! });
    const address = running.server.address(); assert.ok(address && typeof address !== "string");
    return new ErgaClient(`http://127.0.0.1:${address.port}`, token);
  };
  const stop = async () => {
    const server = running;
    running = undefined;
    await server?.close();
  };
  let client = await start();
  for (const session of f.sessions) running!.store.putSession(session);
  await Promise.all(f.ids.map((id, index) => client.teamsControl("connect", f.sessions[index], id)));
  await until(async () => (await Promise.all(f.ids.map(id => client.teamsStatus(id)))).every(status => status.status === "connected"));
  const previous = await Promise.all(f.ids.map(id => client.teamsStatus(id)));
  for (const [index, accountId] of f.ids.entries()) {
    const saved = JSON.parse(await readFile(join(f.home, `teams-state-${accountId}.json`), "utf8")) as {
      binding?: { sessionId: string; accountId: string };
    };
    assert.equal(saved.binding?.sessionId, f.sessions[index]!.id);
    assert.equal(saved.binding?.accountId, accountId);
  }
  await stop();
  f.source[0]!.current = false;
  f.source[1]!.current = true;
  client = await start();
  for (const [index, accountId] of f.ids.entries()) {
    const restored = await client.teamsStatus(accountId);
    assert.equal(restored.sessionId, f.sessions[index]!.id);
    assert.equal(restored.status, "connecting");
    assert.match(restored.error!, /waiting.*session/i);
    assert.notEqual(restored.revision, previous[index]!.revision);
  }
  const reconnected = f.sessions.map(session => ({ ...session, generation: "after-server-restart" }));
  running!.store.putSession(reconnected[1]!);
  await until(async () => (await client.teamsStatus(f.ids[1])).status === "connected");
  assert.equal((await client.teamsStatus(f.ids[0])).status, "connecting");
  running!.store.putSession(reconnected[0]!);
  await until(async () => (await client.teamsStatus(f.ids[0])).status === "connected");
  for (const [index, accountId] of f.ids.entries()) {
    const restored = await client.teamsStatus(accountId);
    assert.equal(restored.generation, "after-server-restart");
    assert.equal(restored.sessionId, f.sessions[index]!.id);
    assert.equal(f.transports[index]!.agents.length, 2);
    assert.equal(f.transports[index]!.sends.length, 1, "Restoring a binding must not resend its connection announcement");
  }
  await client.teamsControl("disconnect", undefined, f.ids[0]);
  await stop();
  client = await start();
  for (const session of reconnected) running!.store.putSession(session);
  await until(async () => (await client.teamsStatus(f.ids[1])).status === "connected");
  assert.equal((await client.teamsStatus(f.ids[0])).status, "disconnected");
  assert.equal((await client.teamsStatus(f.ids[0])).sessionId, undefined);
  assert.equal(f.transports[0]!.agents.length, 2);
  assert.deepEqual(f.transports.map(transport => transport.sends.length), [1, 1]);
  assert.deepEqual(f.source.map(account => account.current), [false, true]);
});

test("restored bindings wait for their selected account without falling back to the new Azure default", async t => {
  const f = await fixture(t);
  await Promise.all([f.connect(0), f.connect(1)]);
  await until(() => f.connector.statuses().every(status => status.status === "connected"));
  await f.connector.close();
  const removed = f.source.shift()!;
  f.source[0]!.current = true;
  const restored = f.createConnector();
  f.services.push(() => restored.close());
  await Promise.all([restored.restore(), restored.restore()]);
  await until(() => restored.status(f.ids[0]).status === "error" && restored.status(f.ids[1]).status === "connected");
  assert.match(restored.status(f.ids[0]).error!, /selected Azure account.*no longer available/);
  assert.equal(restored.status(f.ids[0]).sessionId, f.sessions[0]!.id);
  assert.deepEqual(f.transports.map(transport => transport.agents.length), [1, 2]);
  f.source.push({ ...removed, current: false });
  await until(() => restored.status(f.ids[0]).status === "connected");
  assert.deepEqual(f.transports.map(transport => transport.agents.length), [2, 2]);
  assert.deepEqual(f.transports.map(transport => transport.sends.length), [1, 1]);
  assert.deepEqual(f.source.map(account => account.current), [true, false]);
  assert.equal(f.commands.length, 0);
});

test("a corrupt or misassigned saved binding is explicit and cannot affect another account's recovery", async t => {
  for (const invalid of ["corrupt", "different-account"] as const) {
    await t.test(invalid, async t => {
      const f = await fixture(t);
      await Promise.all([f.connect(0), f.connect(1)]);
      await until(() => f.connector.statuses().every(status => status.status === "connected"));
      await f.connector.close();
      const path = join(f.home, `teams-state-${f.ids[0]}.json`);
      if (invalid === "corrupt") await writeFile(path, "{invalid");
      else {
        const state = await new TeamsStateFile(f.home, f.ids[0]).read();
        state.binding!.accountId = f.ids[1]!;
        await new TeamsStateFile(f.home, f.ids[0]).save(state);
      }
      const restored = f.createConnector();
      f.services.push(() => restored.close());
      await restored.restore();
      await until(() => restored.status(f.ids[1]).status === "connected");
      assert.equal(restored.status(f.ids[0]).status, "error");
      assert.match(restored.status(f.ids[0]).error!, /could not be read|account does not match/);
      assert.deepEqual(f.transports.map(transport => transport.agents.length), [1, 2]);
      assert.deepEqual(f.transports.map(transport => transport.sends.length), [1, 1]);
      assert.equal(f.commands.length, 0);
    });
  }
});

test("disconnect cannot claim success when its saved binding is not safely writable", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t), accountId = f.ids[0]!;
  await f.connect(0);
  await until(() => f.connector.status(accountId).status === "connected");
  const current = f.connector.status(accountId), path = join(f.home, `teams-state-${accountId}.json`);
  const query = { action: "disconnect" as const, id: randomUUID(), accountId,
    sessionId: current.sessionId!, expectedRevision: current.revision };
  await chmod(path, 0o644);
  await assert.rejects(f.connector.control(query), /state could not be saved/);
  assert.equal(f.connector.status(accountId).status, "error");
  assert.equal(JSON.parse(await readFile(path, "utf8")).binding.sessionId, current.sessionId);
  await chmod(path, 0o600);
  assert.equal((await f.connector.control(query)).status, "disconnected");
  assert.equal((await new TeamsStateFile(f.home, accountId).read()).binding, undefined);
  await f.connector.close();
  const restored = f.createConnector();
  f.services.push(() => restored.close());
  await restored.restore();
  assert.equal(restored.status(accountId).status, "disconnected");
  assert.equal(f.transports[0]!.agents.length, 1);
});
