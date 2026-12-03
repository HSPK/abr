import test from "node:test";
import assert from "node:assert/strict";
import { PAGE_STATE_KEY, READING_STATE_KEY, PageStateStorage, pageStateSchema, readingStateSchema, mergeReadingState } from "../../web/src/app/page-state-storage.ts";

const snapshot = () => ({
  version: 1, scope: "a".repeat(64), selection: { id: "session", generation: "old", needsConfirmation: true },
  drafts: [{ id: "session", generation: "old", text: "Keep private draft", mode: "enqueue" }],
  page: "sessions", sidebarOpen: false, sidebarCollapsed: true, sessionTable: false, filtersOpen: false,
  collapsedProjects: ["project"], sidebarWidth: 300, composerHeight: 140, theme: "dark",
  query: "", machine: "all", tag: "", status: "all", machineQuery: "", machineStatus: "all",
  visibleSessions: 100, visibleMachines: 100, sidebarScroll: 50, machineScroll: 0, userIndexOpen: false,
  caret: [4, 4], reading: null,
});
function fixture() {
  const entries = new Map(), warnings = [];
  const storage = {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  };
  return { entries, warnings, storage, state: new PageStateStorage(() => storage, message => warnings.push(message), PAGE_STATE_KEY, pageStateSchema) };
}
test("private page state round trips with exact generation and is discarded for another login scope", () => {
  const f = fixture(), value = snapshot();
  f.state.write(value);
  assert.deepEqual(f.state.read(value.scope), value);
  assert.equal(f.state.read("b".repeat(64)), null);
  assert.equal(f.entries.size, 0);
  f.state.write(value); f.state.clear();
  assert.equal(f.entries.size, 0);
});
test("legacy collapse-only and current expansion snapshots remain compatible", () => {
  for (const projects of [
    { collapsedProjects: ["old"] },
    { expandedProjects: ["new"] },
    { sessionFileStates: [["s1", "/repo", "repository"], ["s2", "/repo", "repository", ["/repo/src"]]] },
    { sessionPanelSide: "left", sessionFileStates: [["s1", "/repo", "repository", [], {
      files: [{ path: "/repo/main.ts", line: 12, column: 3 }], activeFile: "/repo/main.ts", sidebarHidden: true, listWidth: 240,
    }]] },
    {},
  ]) {
    const f = fixture(), value = snapshot();
    delete value.collapsedProjects;
    Object.assign(value, projects);
    f.entries.set(PAGE_STATE_KEY, JSON.stringify(value));
    assert.deepEqual(f.state.read(value.scope), value);
    f.state.write(value);
    assert.deepEqual(f.warnings, []);
  }
});
test("durable reading metadata survives a new tab without retaining its private draft or conversation body", () => {
  const tab = fixture(), durable = fixture(), saved = snapshot();
  const progress = new PageStateStorage(() => durable.storage, message => durable.warnings.push(message), READING_STATE_KEY, readingStateSchema);
  const reading = { id: saved.selection.id, generation: saved.selection.generation,
    epoch: "native:fixture", sequence: 42, key: "event:fixture", offset: -12, eventId: "fixture" };
  const value = { version: 1, scope: saved.scope, selection: saved.selection, reading, readResponses: [["session", "reply-42"]], manualUnread: [] };
  tab.state.write(saved);
  progress.write(value);
  const newTab = fixture();
  assert.equal(newTab.state.read(saved.scope), null);
  const reopened = new PageStateStorage(() => durable.storage, message => durable.warnings.push(message), READING_STATE_KEY, readingStateSchema);
  assert.deepEqual(reopened.read(saved.scope), value);
  assert.doesNotMatch(durable.entries.get(READING_STATE_KEY), /Keep private draft|"drafts"|"content"/);
  assert.equal(reopened.read("b".repeat(64)), null);
  assert.equal(tab.state.read(saved.scope).drafts[0].text, "Keep private draft");
  assert.deepEqual(durable.warnings, []);
});
test("read-marker deltas preserve another tab's newer response, explicit unread changes, expanded projects, project order, and session order", () => {
  const base = { version: 1, scope: "a".repeat(64), selection: null, reading: null,
    readResponses: [["first", "reply-1"], ["second", "reply-1"]], manualUnread: ["first"], expandedProjects: ["p1"], projectOrder: ["p1", "p2"], sessionOrder: ["s1", "s2"] };
  const stored = { ...base, readResponses: [["first", "reply-2"], ["second", "reply-1"], ["third", "reply-3"]], manualUnread: [], expandedProjects: ["p1", "p2"], projectOrder: ["p2", "p1"], sessionOrder: ["s2", "s1"] };
  const incoming = { ...base, readResponses: [["first", "reply-1"], ["second", "reply-2"]], manualUnread: ["first", "fourth"] };
  const merged = mergeReadingState(base, stored, incoming);
  assert.deepEqual(merged.readResponses, [["first", "reply-2"], ["second", "reply-2"], ["third", "reply-3"]]);
  assert.deepEqual(merged.manualUnread, ["fourth"]);
  assert.deepEqual(merged.expandedProjects, ["p1", "p2"]);
  assert.deepEqual(merged.projectOrder, ["p2", "p1"]);
  assert.deepEqual(merged.sessionOrder, ["s2", "s1"]);
  const reordered = mergeReadingState(base, stored, { ...incoming, expandedProjects: [], projectOrder: ["p3", "p1", "p2"], sessionOrder: ["s3", "s1", "s2"] });
  assert.deepEqual(reordered.expandedProjects, []);
  assert.deepEqual(reordered.projectOrder, ["p3", "p1", "p2"]);
  assert.deepEqual(reordered.sessionOrder, ["s3", "s1", "s2"]);
  assert.deepEqual(mergeReadingState(incoming, merged, incoming), merged);
});
test("shared reading storage can be saved again after another tab removes its cached entry", () => {
  const shared = fixture();
  const progress = new PageStateStorage(() => shared.storage, message => shared.warnings.push(message), READING_STATE_KEY, readingStateSchema);
  const value = { version: 1, scope: snapshot().scope, selection: snapshot().selection, reading: null,
    readResponses: [["session", "reply-42"]], manualUnread: [] };
  progress.write(value);
  shared.entries.delete(READING_STATE_KEY);
  assert.equal(progress.read(value.scope), null);
  progress.write(value);
  assert.deepEqual(progress.read(value.scope), value);
  assert.deepEqual(shared.warnings, []);
});
test("local file tabs and panel placement preserve other tabs' unrelated session changes", () => {
  const first = ["one", "/repo", "repository", [], { files: [{ path: "/repo/one.ts" }], activeFile: "/repo/one.ts" }];
  const second = ["two", "/repo", "repository", [], { files: [{ path: "/repo/two.ts" }], activeFile: "/repo/two.ts" }];
  const base = { version: 1, scope: "a".repeat(64), selection: null, reading: null,
    sessionPanel: "files", sessionPanelSide: "right", sessionPanelWidth: null, sessionFileStates: [first, second] };
  const changedFirst = [...first.slice(0, 4), { ...first[4], sidebarHidden: true }];
  const changedSecond = [...second.slice(0, 4), { files: [], activeFile: "" }];
  const stored = { ...base, sessionPanelSide: "left", sessionPanelWidth: 600, sessionFileStates: [changedFirst, second] };
  const incoming = { ...base, sessionFileStates: [first, changedSecond] };
  const merged = mergeReadingState(base, stored, incoming);
  assert.deepEqual(merged.sessionFileStates, [changedFirst, changedSecond]);
  assert.equal(merged.sessionPanelSide, "left");
  assert.equal(merged.sessionPanelWidth, 600);
  assert.equal(readingStateSchema.safeParse(merged).success, true);
});
test("read-marker pruning cannot remove another tab's newer value and merged metadata remains bounded", () => {
  const base = { version: 1, scope: "a".repeat(64), selection: null, reading: null,
    readResponses: [["old", "reply-1"]], manualUnread: [] };
  const stored = { ...base, readResponses: [["old", "reply-2"], ...Array.from({ length: 511 }, (_, i) => [`session-${i}`, "reply"])] };
  const incoming = { ...base, readResponses: [] };
  assert.equal(mergeReadingState(base, stored, incoming).readResponses[0][1], "reply-2");
  const merged = mergeReadingState(base, stored, { ...incoming, readResponses: [["new", "reply-3"]] });
  assert.equal(merged.readResponses.length, 512);
  assert.deepEqual(merged.readResponses.at(-1), ["new", "reply-3"]);
  assert.equal(readingStateSchema.safeParse(merged).success, true);
});
test("malformed or oversized state fails explicitly and never leaves an older saved draft behind", () => {
  const f = fixture();
  f.entries.set(PAGE_STATE_KEY, "{bad json");
  assert.equal(f.state.read("a".repeat(64)), null);
  assert.equal(f.entries.size, 0);
  assert.equal(f.warnings.length, 1);
  f.state.write(snapshot());
  f.state.write({ ...snapshot(), drafts: Array.from({ length: 20 }, (_, id) => ({
    id: `session-${id}`, generation: "g", text: "x".repeat(65536), mode: "immediate",
  })) });
  assert.equal(f.entries.size, 0);
  assert.match(f.warnings.at(-1), /too large/);
});
test("small page snapshots normalize mobile rubber-band offsets without losing drafts", () => {
  const f = fixture(), value = { ...snapshot(), sidebarScroll: -12.5, machineScroll: -48 };
  assert.ok(JSON.stringify(value).length < 2048);
  f.state.write(value);
  assert.deepEqual(f.state.read(value.scope), { ...value, sidebarScroll: 0, machineScroll: 0 });
  assert.deepEqual(f.warnings, []);
});
test("invalid small snapshots identify fields without exposing draft text or claiming a size failure", () => {
  const f = fixture(), value = { ...snapshot(), composerHeight: NaN };
  f.state.write(snapshot());
  f.state.write(value);
  assert.equal(f.entries.size, 0, "an older draft must not be restored as the current draft");
  assert.match(f.warnings.at(-1), /invalid.*composerHeight/i);
  assert.doesNotMatch(f.warnings.at(-1), /too large|Keep private draft/);
});
test("quota failure clears the prior snapshot and reports loss of refresh persistence", () => {
  const f = fixture();
  f.state.write(snapshot());
  f.storage.setItem = () => { throw new DOMException("Full", "QuotaExceededError"); };
  f.state.write({ ...snapshot(), query: "new" });
  assert.equal(f.entries.size, 0);
  assert.match(f.warnings.at(-1), /could not save/);
});
test("machine pin preference persists independently while old page snapshots stay compatible", () => {
  const f = fixture();
  f.state.write({ ...snapshot(), machinePinned: false, sidebarCollapsed: false });
  assert.equal(f.state.read("a".repeat(64)).machinePinned, false);
  assert.equal(f.state.read("a".repeat(64)).sidebarCollapsed, false);
  f.state.write(snapshot());
  assert.equal(f.state.read("a".repeat(64)).machinePinned, undefined);
});
test("spaces page restores without changing the saved session or draft", () => {
  const f = fixture(), value = { ...snapshot(), page: "spaces" };
  f.state.write(value);
  assert.deepEqual(f.state.read(value.scope), value);
});
test("legacy snapshots discard only obsolete layouts and map the boards page to spaces", () => {
  const preferences = { layout: "grid", grouping: "project", statusGroups: false, showEmptyGroups: false,
    sort: "manual", direction: "desc", query: "api", status: "all", starredOnly: false, cardWidth: 400,
    cardHeight: 360, collapsed: false, projectsCollapsed: true, expandedProjects: [], collapsedGroups: [],
    cards: [["session", { collapsed: true }]], order: ["session"] };
  const workspace = { activeId: "status", tabs: [
    { id: "projects", name: "Projects", type: "projects", preferences },
    { id: "status", name: "Operations", type: "status", preferences: { ...preferences, layout: "columns" } },
  ] };
  for (const page of ["boards", "sessions"]) for (const obsolete of [{}, { boardPreferences: preferences }, { boardWorkspace: workspace }]) {
    const f = fixture(), saved = { ...snapshot(), page, manualUnread: ["session"], sessionPanel: "files" };
    f.entries.set(PAGE_STATE_KEY, JSON.stringify({ ...saved, ...obsolete }));
    const restored = f.state.read(saved.scope);
    assert.deepEqual(restored, { ...saved, page: page === "boards" ? "spaces" : page });
    f.state.write(restored);
    assert.doesNotMatch(f.entries.get(PAGE_STATE_KEY), /boardPreferences|boardWorkspace|"boards"/);
    assert.deepEqual(f.warnings, []);
  }
});
