import test from "node:test";
import assert from "node:assert/strict";
import { boardSession, boardGroups, boardSections, boardState, filterBoardSessions } from "../../web/src/features/boards/model.ts";
import { boardPreferencesSchema, defaultBoardPreferences, moveBoardCard, updateBoardCard } from "../../web/src/features/boards/preferences.ts";
import { sessions } from "../browser/fixtures.mjs";

const session = (patch = {}) => ({ ...boardSession(sessions()[0], "Machine A", true), ...patch });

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
  const ungrouped = { ...defaults, grouping: "none" };
  assert.deepEqual(boardSections(rows, { ...ungrouped, sort: "name", direction: "asc" })[0].lanes[0].sessions.map(row => row.id), ["c", "b", "a"]);
  assert.deepEqual(boardSections(rows, { ...ungrouped, sort: "updated" })[0].lanes[0].sessions.map(row => row.id), ["a", "b", "c"]);
  assert.deepEqual(boardSections(rows, { ...ungrouped, sort: "starred" })[0].lanes[0].sessions.map(row => row.id), ["b", "a", "c"]);
  assert.deepEqual(boardSections(rows, { ...ungrouped, order: ["c"] })[0].lanes[0].sessions.map(row => row.id), ["c", "a", "b"]);
  assert.deepEqual(filterBoardSessions(rows, { ...defaults, query: "work ship" }).map(row => row.id), ["a"]);
  assert.deepEqual(filterBoardSessions(rows, { ...defaults, starredOnly: true, status: "running" }).map(row => row.id), ["b"]);
  assert.equal(boardSections(rows, { ...defaults, grouping: "machine" }).length, 2);
  assert.equal(boardSections(rows, { ...defaults, grouping: "none", layout: "columns" })[0].lanes.length, 1);
  assert.equal(boardSections(rows, { ...defaults, grouping: "none", layout: "columns", showEmptyGroups: true })[0].lanes.length, 6);
  assert.deepEqual(rows.map(row => row.id), ["a", "b", "c"]);
});

test("machine partitions retain names and manual order while search reads each session once", () => {
  let searches = 0;
  const rows = [
    session({ id: "z", machineId: "b", machineName: "First B", title: "Ship Work" }),
    session({ id: "a", machineId: "a", machineName: "Machine A", title: "Ship Work" }),
    session({ id: "b", machineId: "b", machineName: "Later B", title: "Ship Work" }),
  ].map(row => ({ ...row, get tags() { searches++; return ["release"]; } }));
  const preferences = { ...defaultBoardPreferences(), grouping: "machine", query: "SHIP work release", sort: "manual", order: ["z", "b", "a"] };
  const groups = boardSections(rows, preferences);
  assert.equal(searches, rows.length);
  assert.deepEqual(groups.map(group => [group.label, group.lanes[0].sessions.map(row => row.id)]),
    [["Machine A", ["a"]], ["First B", ["z", "b"]]]);
  assert.deepEqual(rows.map(row => row.id), ["z", "a", "b"]);
});

test("board sort setup is shared across groups and skips unused or collapsed order data", () => {
  const rows = [];
  for (let index = 0; index < 12; index++) rows.push(session({
    id: `card-${index}`, machineId: `machine-${index % 4}`, machineName: `Machine ${index % 4}`, cwd: `/project-${index % 4}`,
  }));
  const order = rows.map(row => row.id).reverse();
  for (const grouping of ["project", "machine"]) for (const sort of ["manual", "updated", "starred", "name"]) {
    let orderReads = 0;
    const groups = boardSections(rows, { ...defaultBoardPreferences(), grouping, sort, projectsCollapsed: false,
      get order() { orderReads++; return order; } });
    assert.equal(orderReads, sort === "manual" ? 1 : 0, `${grouping}/${sort}`);
    if (sort === "manual") assert.deepEqual(groups.map(group => group.lanes[0].sessions.map(row => row.id)),
      [["card-8", "card-4", "card-0"], ["card-9", "card-5", "card-1"], ["card-10", "card-6", "card-2"], ["card-11", "card-7", "card-3"]]);
  }
  const collapsed = boardSections(rows, { ...defaultBoardPreferences(),
    get order() { assert.fail("Collapsed projects must not prepare card ordering"); } });
  assert.ok(collapsed.every(group => !group.lanes.length));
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
