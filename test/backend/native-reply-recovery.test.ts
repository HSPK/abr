import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeHistoryReader } from "../../dist/history/native-history.js";
import { BridgeStore } from "../../dist/storage/store.js";
import { HistorySourceError, type HistoryRead } from "../../dist/history/history-source.js";
import { sessionKey, type Session, type CommandResult } from "../../dist/protocol.js";
import { teamsHistoryHead, teamsReply } from "../../dist/teams/teams-replies.js";
import { startServer } from "../../dist/server.js";
import type { HistoryQuery } from "../../dist/history/history-source.js";
import type { StoredEvent } from "../../dist/storage/store.js";

async function nativeFixture(context: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "abr-reply-source-")), nativeSessionId = randomUUID();
  const directory = join(home, "session-state", nativeSessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "events.jsonl");
  const session: Session = { id: sessionKey("recovery-machine", "extension", nativeSessionId), nativeSessionId,
    machineId: "recovery-machine", adapter: "extension", generation: "extension-1", title: "Native reply",
    cwd: home, connected: true, activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false } };
  const event = (type: string, data: Record<string, unknown>, id = randomUUID()) =>
    ({ id, type, timestamp: new Date().toISOString(), data });
  context.after(() => rm(home, { recursive: true, force: true }));
  return { home, path, session, event };
}

test("accepted receipt and lastResponse recover an existing native body after an RPC timeout without resubmitting", async context => {
  const home = await mkdtemp(join(tmpdir(), "abr-native-reply-")), nativeSessionId = randomUUID(), machineId = randomUUID();
  const directory = join(home, "session-state", nativeSessionId), path = join(directory, "events.jsonl");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const native = (type: string, data: Record<string, unknown>, id = randomUUID()) =>
    ({ id, type, timestamp: new Date().toISOString(), data });
  await writeFile(path, JSON.stringify(native("session.start", {})) + "\n", { mode: 0o600 });
  const reader = new NativeHistoryReader({ copilotHome: home }), store = new BridgeStore(":memory:", { history: false });
  context.after(async () => { reader.close(); store.close(); await rm(home, { recursive: true, force: true }); });
  const session: Session = { id: sessionKey(machineId, "extension", nativeSessionId), nativeSessionId, machineId,
    adapter: "extension", generation: "extension-1", title: "Create Worktree for rlb-patch-data", cwd: "/fixture",
    connected: true, activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false } };
  store.putSession(session);
  const read: HistoryRead = (target, query) => reader.read(target, query), signal = new AbortController().signal;
  const head = await teamsHistoryHead(read, session, signal), messageId = randomUUID(), replyId = randomUUID(), commandId = randomUUID();
  const receipt: CommandResult = { commandId, sessionId: session.id, generation: session.generation, status: "accepted", messageId };
  store.addCommand({ id: commandId, sessionId: session.id, generation: session.generation, kind: "prompt", text: "Create the worktree once" }, receipt);
  store.putSession({ ...session, lastResponse: { id: replyId, completed: true } });
  const answer = "The requested worktree already exists in native history.";
  await appendFile(path, [
    native("user.message", { content: "Create the worktree once", messageId }),
    ...Array.from({ length: 70 }, (_, index) => native("tool.execution_start", { toolCallId: `tool-${index}`, toolName: "view" })),
    native("assistant.message", { content: answer, phase: "final_answer" }, replyId),
  ].map(event => JSON.stringify(event) + "\n").join(""));
  const source = await readFile(path, "utf8");
  assert.throws(() => store.history(session.id), /Persistent history is disabled/, "Bridge metadata has no assistant transcript");
  let attempts = 0;
  const recovering: HistoryRead = async (target, query) => {
    if (++attempts === 1) throw new HistorySourceError("History RPC timed out", 504);
    return read(target, query);
  };
  assert.equal(await teamsReply({ read: recovering, session: () => store.getSession(session.id)!, messageId, head,
    signal, waiting: async () => {}, intervalMs: 1, timeoutMs: 2000 }), answer);
  assert.ok(attempts >= 3, "Recovery reads page boundaries instead of skipping to the watermark");
  assert.deepEqual(store.command(commandId)?.result, receipt, "Read recovery must not fabricate command completion");
  assert.equal(store.results().length, 1, "No duplicate command is created");
  assert.throws(() => store.history(session.id), /Persistent history is disabled/, "Recovery never persists transcript bodies");
  assert.equal(await readFile(path, "utf8"), source, "Native history is read-only");
});

test("a reply still being committed is recovered only after its newline without writing or resending input", async context => {
  const f = await nativeFixture(context), messageId = randomUUID(), reply = f.event("assistant.message", { content: "Committed answer", phase: "final_answer" });
  const reader = new NativeHistoryReader({ copilotHome: f.home });
  context.after(() => reader.close());
  await writeFile(f.path, JSON.stringify(f.event("session.start", {})) + "\n");
  const read: HistoryRead = (session, query) => reader.read(session, query), signal = new AbortController().signal;
  const head = await teamsHistoryHead(read, f.session, signal);
  await appendFile(f.path, JSON.stringify(f.event("user.message", { content: "Already delivered", messageId })) + "\n" + JSON.stringify(reply));
  let pages = 0;
  const readonly: HistoryRead = async (session, query) => {
    assert.equal(query.operation, "history");
    if (++pages === 2) await appendFile(f.path, "\n");
    const result = await read(session, query);
    if (pages === 1) assert.doesNotMatch(JSON.stringify(result), /Committed answer/);
    return result;
  };
  assert.equal(await teamsReply({ read: readonly, session: () => f.session, head, messageId, signal,
    waiting: async () => {}, intervalMs: 1, timeoutMs: 2000 }), "Committed answer");
  assert.equal(pages, 2);
  assert.equal((await readFile(f.path, "utf8")).split("\n").filter(Boolean).length, 3, "Only the fixture writer commits data");
});

test("HTTP recovers metadata-only lastResponse after server and native-reader restart and rejects a changed generation", async context => {
  const f = await nativeFixture(context), replyId = randomUUID(), messageId = randomUUID(), commandId = randomUUID();
  await writeFile(f.path, [
    f.event("user.message", { content: "Already accepted", messageId }),
    f.event("assistant.message", { content: "Native answer survives restart", phase: "final_answer" }, replyId),
  ].map(event => JSON.stringify(event) + "\n").join(""));
  const source = await readFile(f.path, "utf8"), token = "recovery-test-token-".repeat(4);
  let reader = new NativeHistoryReader({ copilotHome: f.home });
  let hold: (() => Promise<void>) | undefined;
  const options = { host: "127.0.0.1", port: 0, home: join(f.home, "bridge"), token,
    historyRead: async (session: Session, query: HistoryQuery) => {
      const result = await reader.read(session, query);
      if (hold) await hold();
      return result;
    } };
  let service = await startServer(options);
  context.after(async () => { await service.close(); reader.close(); });
  const receipt: CommandResult = { commandId, sessionId: f.session.id, generation: f.session.generation, status: "accepted", messageId };
  await service.store.putSession({ ...f.session, lastResponse: { id: replyId, completed: true } });
  await service.store.addCommand({ id: commandId, sessionId: f.session.id, generation: f.session.generation,
    kind: "prompt", text: "Already accepted" }, receipt);
  const get = (suffix = "") => {
    const address = service.server.address();
    assert.ok(address && typeof address !== "string");
    return fetch(`http://127.0.0.1:${address.port}/api/sessions/${encodeURIComponent(f.session.id)}/events/${replyId}${suffix}`,
      { headers: { authorization: `Bearer ${token}` } });
  };
  const first = await get();
  assert.equal(first.status, 200);
  const original = await first.json() as StoredEvent & { historyEpoch: string };
  assert.equal(original.event.data.content, "Native answer survives restart");
  await service.close();
  reader.close();
  reader = new NativeHistoryReader({ copilotHome: f.home });
  service = await startServer(options);
  assert.equal(service.store.getSession(f.session.id)?.lastResponse?.id, replyId);
  assert.equal((await get(`?historyEpoch=${encodeURIComponent(original.historyEpoch)}`)).status, 200,
    "An unchanged journal may retain its integrity guard across reader recreation");
  await rename(f.path, `${f.path}.previous`);
  await writeFile(f.path, source, { mode: 0o600 });
  const stale = await get(`?historyEpoch=${encodeURIComponent(original.historyEpoch)}`);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { code: string }).code, "history_changed");
  const recovered = await get();
  assert.equal(recovered.status, 200);
  const fresh = await recovered.json() as StoredEvent & { historyEpoch: string };
  assert.notEqual(fresh.historyEpoch, original.historyEpoch);
  assert.equal(fresh.event.data.content, "Native answer survives restart");
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  hold = async () => { started(); await gate; };
  const pending = get();
  await entered;
  await service.store.putSession({ ...service.store.getSession(f.session.id)!, generation: "extension-2" });
  hold = undefined; release();
  const changed = await pending;
  assert.equal(changed.status, 409);
  assert.equal((await changed.json() as { code: string }).code, "history_changed");
  assert.equal((await get()).status, 200, "The new binding may read the same authoritative native reply");
  assert.deepEqual((await service.store.command(commandId))?.result, receipt);
  assert.equal((await service.store.resultPage()).results.length, 1, "Opening, restart and rebinding must not create another command");
  assert.equal(await readFile(f.path, "utf8"), source);
});
