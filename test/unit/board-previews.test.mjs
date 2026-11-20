import test from "node:test";
import assert from "node:assert/strict";
import { BoardPreviews } from "../../web/src/features/boards/previews.ts";
import { boardSession, boardGroups } from "../../web/src/features/boards/model.ts";
import { sessions } from "../browser/fixtures.mjs";

const session = (patch = {}) => ({ ...boardSession(sessions()[0], "Machine A", true), ...patch });
const event = (id, type = "assistant.message", content = "Latest reply", data = {}) => ({
  sequence: id, event: { id: String(id), sessionId: session().id, generation: "old-native-generation",
    type, timestamp: new Date().toISOString(), data: { content, ...data } },
});
const page = (events = [event(10)], patch = {}) => ({
  events, cursor: 10, oldestCursor: events[0]?.sequence ?? null, hasEarlier: false, hasMore: false,
  historyEpoch: "native-file-1", ...patch,
});
const signal = () => new AbortController().signal;
const flush = () => new Promise(resolve => setImmediate(resolve));

test("board sections separate machines and projects without activity or star-driven panel movement", () => {
  const rows = [
    session({ id: "z", cwd: "/a/project" }), session({ id: "a", cwd: "/a/project", starred: true }),
    session({ id: "b", cwd: "/b/project" }),
    session({ id: "c", machineId: "other", machineName: "Machine B", cwd: "/a/project" }),
  ];
  const groups = boardGroups(rows);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups[0].sessions.map(row => row.id), ["a", "z"]);
  const changed = boardGroups(rows.map(row => ({ ...row, starred: !row.starred, activity: "idle" })));
  assert.deepEqual(changed.map(group => [group.id, group.sessions.map(row => row.id)]),
    groups.map(group => [group.id, group.sessions.map(row => row.id)]));
});

test("previews use bounded compact GET pages, carry epochs and exclude child replies", async () => {
  const calls = [];
  const reader = new BoardPreviews(async (path, options) => {
    calls.push({ url: new URL(path, "http://fixture"), options });
    return calls.length === 1
      ? page([event(9, "user.message"), event(10, "assistant.message", "Child answer", { agentId: "child" })], { hasEarlier: true })
      : page([event(8, "assistant.message", "x".repeat(2000))]);
  }, assert.fail);
  assert.deepEqual(await reader.read(session(), signal()), { text: "x".repeat(600), earlier: false });
  assert.equal(calls.length, 2);
  for (const { url, options } of calls) {
    assert.equal(url.pathname, `/api/sessions/${encodeURIComponent(session().id)}/events`);
    assert.equal(url.searchParams.get("compact"), "true");
    assert.equal(url.searchParams.get("view"), "conversation");
    assert.equal(url.searchParams.get("limit"), "8");
    assert.equal(url.searchParams.has("generation"), false);
    assert.equal(options.method, undefined);
    assert.equal(options.body, undefined);
  }
  assert.equal(calls[0].url.searchParams.get("tail"), "true");
  assert.equal(calls[1].url.searchParams.get("before"), "9");
  assert.equal(calls[1].url.searchParams.get("historyEpoch"), "native-file-1");
});

test("previews stop at the bounded scan boundary instead of declaring older replies absent", async () => {
  let calls = 0;
  const reader = new BoardPreviews(async () => page([event(20 - ++calls, "user.message")], { hasEarlier: true }), assert.fail);
  assert.deepEqual(await reader.read(session(), signal()), { text: "", earlier: true });
  assert.equal(calls, 3);
});

test("cache binds generation and response identity, supports refresh, is bounded and clears at sign-out", async () => {
  let calls = 0;
  const reader = new BoardPreviews(async path => {
    calls++;
    const result = page();
    result.events[0].event.sessionId = decodeURIComponent(new URL(path, "http://fixture").pathname.split("/")[3]);
    return result;
  }, assert.fail);
  await reader.read(session(), signal());
  await reader.read(session(), signal());
  assert.equal(calls, 1);
  await reader.read(session({ generation: "new" }), signal());
  await reader.read(session({ responseId: "new-reply" }), signal());
  await reader.read(session(), signal(), true);
  assert.equal(calls, 4);
  for (let index = 0; index < 128; index++) await reader.read(session({ id: `session-${index}` }), signal());
  await reader.read(session(), signal());
  assert.equal(calls, 133);
  reader.clear();
  await reader.read(session(), signal());
  assert.equal(calls, 134);
});

test("transient errors and changed history are never cached as successful empty previews", async () => {
  let fail = true;
  const reader = new BoardPreviews(async () => {
    if (fail) throw new Error("RPC timeout");
    return page();
  }, assert.fail);
  await assert.rejects(reader.read(session(), signal()), /RPC timeout/);
  fail = false;
  assert.equal((await reader.read(session(), signal())).text, "Latest reply");
  let calls = 0;
  const changed = new BoardPreviews(async () => ++calls === 1
    ? page([event(10, "user.message")], { hasEarlier: true })
    : page([event(5)], { historyEpoch: "replaced-file" }), assert.fail);
  await assert.rejects(changed.read(session(), signal()), /history changed/i);
  const wrong = new BoardPreviews(async () => page([{ ...event(10), event: { ...event(10).event, sessionId: "other" } }]), assert.fail);
  await assert.rejects(wrong.read(session(), signal()), /Invalid timeline event/);
});

test("at most three reads run; cancelling queued and in-flight panels cannot publish or cache stale replies", async () => {
  let running = 0, maximum = 0;
  const releases = [];
  const reader = new BoardPreviews(async () => {
    running++;
    maximum = Math.max(maximum, running);
    await new Promise(resolve => releases.push(resolve));
    running--;
    return page();
  }, assert.fail);
  const controllers = Array.from({ length: 5 }, () => new AbortController());
  const results = controllers.map((controller, index) =>
    reader.read(session({ generation: String(index) }), controller.signal).catch(error => error.name));
  assert.equal(releases.length, 3);
  controllers[3].abort();
  controllers[0].abort();
  releases[0]();
  await flush();
  assert.equal(releases.length, 4);
  reader.clear();
  for (const release of releases) release();
  assert.deepEqual(await Promise.all(results), Array(5).fill("AbortError"));
  assert.equal(maximum, 3);
});
