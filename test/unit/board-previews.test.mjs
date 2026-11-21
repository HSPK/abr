import test from "node:test";
import assert from "node:assert/strict";
import { BoardPreviews } from "../../web/src/features/boards/previews.ts";
import { boardSession, boardGroups, boardSections, boardState, filterBoardSessions, sortBoardSessions } from "../../web/src/features/boards/model.ts";
import { boardPreferencesSchema, defaultBoardPreferences, moveBoardCard, updateBoardCard } from "../../web/src/features/boards/preferences.ts";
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
      : page([event(8, "assistant.message", "x".repeat(12000))]);
  }, assert.fail);
  assert.deepEqual(await reader.read(session(), signal()), { text: "x".repeat(8192), earlier: false, truncated: true });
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

test("board lanes follow authoritative status with offline and pending-input precedence", () => {
  const rows = [
    session({ id: "running" }),
    session({ id: "unread", activity: "idle", statusTone: "unread" }),
    session({ id: "waiting", activity: "waiting" }),
    session({ id: "input", statusTone: "warn" }),
    session({ id: "idle", activity: "unknown", statusTone: "idle" }),
    session({ id: "offline", connected: false, statusTone: "unread" }),
    session({ id: "machine-offline", machineConnected: false, statusTone: "warn" }),
  ];
  assert.deepEqual(rows.map(boardState), ["running", "unread", "waiting", "attention", "idle", "offline", "offline"]);
  const preferences = { ...defaultBoardPreferences(), projectsCollapsed: false, statusGroups: true };
  const result = boardSections(rows, preferences);
  assert.equal(result.length, 1);
  assert.equal(result[0].count, 7);
  assert.deepEqual(result[0].lanes.find(lane => lane.state === "offline").sessions.map(row => row.id), ["machine-offline", "offline"]);
  const changed = boardSections(rows.map(row => row.id === "running" ? { ...row, activity: "idle", statusTone: "unread" } : row), preferences);
  assert.equal(changed[0].lanes.find(lane => lane.state === "running"), undefined);
  assert.deepEqual(changed[0].lanes.find(lane => lane.state === "unread").sessions.map(row => row.id), ["running", "unread"]);
  assert.equal(rows[0].activity, "running");
});

test("board layouts combine machine/project grouping, filtering and deterministic sorts without mutating inventory", () => {
  const rows = [
    session({ id: "a", title: "Work 10", updatedAt: "2026-01-03T00:00:00Z", tags: ["ship"], starred: false }),
    session({ id: "b", title: "Work 2", updatedAt: "2026-01-02T00:00:00Z", starred: true }),
    session({ id: "c", title: "Other", updatedAt: "2026-01-01T00:00:00Z", machineId: "other", machineName: "Machine B" }),
  ];
  const defaults = defaultBoardPreferences();
  assert.deepEqual(sortBoardSessions(rows, { ...defaults, sort: "name", direction: "asc" }).map(row => row.id), ["c", "b", "a"]);
  assert.deepEqual(sortBoardSessions(rows, { ...defaults, sort: "updated" }).map(row => row.id), ["a", "b", "c"]);
  assert.deepEqual(sortBoardSessions(rows, { ...defaults, sort: "starred" }).map(row => row.id), ["b", "a", "c"]);
  assert.deepEqual(filterBoardSessions(rows, { ...defaults, query: "work ship" }).map(row => row.id), ["a"]);
  assert.deepEqual(filterBoardSessions(rows, { ...defaults, starredOnly: true, status: "running" }).map(row => row.id), ["b"]);
  assert.equal(boardSections(rows, { ...defaults, grouping: "machine" }).length, 2);
  assert.equal(boardSections(rows, { ...defaults, grouping: "none", layout: "columns" })[0].lanes.length, 1);
  assert.equal(boardSections(rows, { ...defaults, grouping: "none", layout: "columns", showEmptyGroups: true })[0].lanes.length, 6);
  assert.deepEqual(rows.map(row => row.id), ["a", "b", "c"]);
});

test("projects default to headers only, including new projects; expanding materializes only the selected project", () => {
  const rows = [session({ id: "a", cwd: "/a" }), session({ id: "b", cwd: "/b" })];
  const defaults = defaultBoardPreferences(), initial = boardSections(rows, defaults);
  assert.deepEqual(initial.map(group => [group.count, group.lanes]), [[1, []], [1, []]]);
  const preferences = { ...defaults, expandedProjects: [initial[0].id] };
  const expanded = boardSections([...rows, session({ id: "new", cwd: "/new" })], preferences);
  assert.deepEqual(expanded.flatMap(group => group.lanes.flatMap(lane => lane.sessions.map(row => row.id))), ["a"]);
  const collapsed = boardSections(rows, { ...preferences, collapsedGroups: [initial[0].id] });
  assert.ok(collapsed.every(group => !group.lanes.length));
  const all = boardSections(rows, { ...defaults, projectsCollapsed: false });
  assert.ok(all.every(group => group.lanes.length));
  const machine = boardSections(rows, { ...defaults, grouping: "machine" });
  assert.equal(machine[0].lanes[0].sessions.length, 2);
});

test("manual order preserves filtered-out sessions and card settings remain bounded across restores", () => {
  const next = moveBoardCard(["a", "hidden", "b", "gone"], ["a", "hidden", "b", "new"], "b", "a");
  assert.deepEqual(next, ["b", "a", "hidden", "new"]);
  assert.deepEqual(moveBoardCard(next, ["a", "hidden", "b", "new"], "b", "hidden", true), ["a", "hidden", "b", "new"]);
  assert.deepEqual(moveBoardCard(next, ["a", "hidden", "b", "new"], "missing", "a"), next);
  let cards = [];
  for (let i = 0; i < 300; i++) cards = updateBoardCard(cards, `card-${i}`, { height: 320, collapsed: true });
  assert.equal(cards.length, 256);
  cards = updateBoardCard(cards, "card-299", { collapsed: false, expanded: true, width: 480 });
  assert.deepEqual(cards.at(-1), ["card-299", { height: 320, collapsed: false, expanded: true, width: 480 }]);
  assert.equal(boardPreferencesSchema.safeParse({ ...defaultBoardPreferences(), cards }).success, true);
  for (const patch of [{ cardWidth: 0 }, { cardHeight: Infinity }, { layout: "invalid" }, { cards: [["a", { height: 10000 }]] },
    { cards: [["a", { width: 901 }]] }, { cards: [["a", { width: 259 }]] }]) {
    assert.equal(boardPreferencesSchema.safeParse({ ...defaultBoardPreferences(), ...patch }).success, false);
  }
});

test("shortened native content stays explicitly partial even below the preview character bound", async () => {
  const reader = new BoardPreviews(async () => page([event(10, "assistant.message", "Native excerpt", { contentTruncated: true })]), assert.fail);
  assert.deepEqual(await reader.read(session(), signal()), { text: "Native excerpt", earlier: false, truncated: true });
});
