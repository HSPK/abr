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
  value.sessionBrowserStates = [["session", { tabs: ["http://localhost:5173/"], active: 0, expanded: true }]];
  f.state.write(value);
  assert.deepEqual(f.state.read(value.scope), value);
  assert.equal(f.state.read("b".repeat(64)), null);
  assert.equal(f.entries.size, 0);
  f.state.write(value); f.state.clear();
  assert.equal(f.entries.size, 0);
});
test("a large draft takes priority over recoverable browser addresses", () => {
  const f = fixture(), value = snapshot();
  value.drafts[0].text = "x".repeat(995000);
  const tabs = ["http://localhost:5173/" + "x".repeat(6000)];
  f.state.write({ ...value, sessionBrowserStates: [["session", { tabs, active: 0, expanded: false }]] });
  assert.deepEqual(f.state.read(value.scope), value);
  assert.deepEqual(f.warnings, []);
});
test("a draft over the send limit keeps its tail and caret across refresh", () => {
  const f = fixture(), value = snapshot();
  value.drafts[0].text = "x".repeat(65536) + "Z";
  value.caret = [65537, 65537];
  f.state.write(value);
  const restored = f.state.read(value.scope);
  assert.equal(restored?.drafts[0].text, value.drafts[0].text);
  assert.deepEqual(restored?.caret, value.caret);
  assert.deepEqual(f.warnings, []);
});

test("legacy collapse-only and current expansion snapshots remain compatible", () => {
  for (const projects of [
    { collapsedProjects: ["old"] },
    { expandedProjects: ["new"] },
    { sessionFileStates: [["s1", "/repo", "repository"], ["s2", "/repo", "repository", ["/repo/src"]]] },
    { sessionPanelSide: "left", sessionFileStates: [["s1", "/repo", "repository", [], {
      files: [{ path: "/repo/main.ts", line: 12, column: 3 }], activeFile: "/repo/main.ts", sidebarHidden: true, listWidth: 80,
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
test("old Focus tabs fall back to the conversation while project tabs restore their own location", () => {
  const f = fixture(), value = snapshot();
  f.entries.set(PAGE_STATE_KEY, JSON.stringify({ ...value, page: "focus" }));
  assert.deepEqual(f.state.read(value.scope), value);
  const project = { ...value, page: "project", projectId: JSON.stringify(["machine", "/repo"]) };
  f.state.write(project);
  assert.deepEqual(f.state.read(value.scope), project);
});
test("retiring the inbox preserves the selected session and draft in an old tab", () => {
  const f = fixture(), value = snapshot();
  f.entries.set(PAGE_STATE_KEY, JSON.stringify({ ...value, page: "notifications", completionNotices: [{ key: "legacy" }] }));
  const restored = f.state.read(value.scope);
  assert.deepEqual(restored, value);
  f.state.write(restored);
  assert.deepEqual(JSON.parse(f.entries.get(PAGE_STATE_KEY)), value);
  assert.deepEqual(f.warnings, []);
});
test("durable reading metadata survives a new tab without retaining its private draft or conversation body", () => {
  const tab = fixture(), durable = fixture(), saved = snapshot();
  const progress = new PageStateStorage(() => durable.storage, message => durable.warnings.push(message), READING_STATE_KEY, readingStateSchema);
  const reading = { id: saved.selection.id, generation: saved.selection.generation,
    epoch: "native:fixture", sequence: 42, key: "event:fixture", offset: -12, eventId: "fixture" };
  const value = { version: 1, scope: saved.scope, selection: saved.selection, reading };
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
test("reading metadata preserves another tab's expanded projects, project order, and session order", () => {
  const base = { version: 1, scope: "a".repeat(64), selection: null, reading: null,
    expandedProjects: ["p1"], projectOrder: ["p1", "p2"], sessionOrder: ["s1", "s2"] };
  const stored = { ...base, expandedProjects: ["p1", "p2"], projectOrder: ["p2", "p1"], sessionOrder: ["s2", "s1"] };
  const incoming = { ...base };
  const merged = mergeReadingState(base, stored, incoming);
  assert.deepEqual(merged.expandedProjects, ["p1", "p2"]);
  assert.deepEqual(merged.projectOrder, ["p2", "p1"]);
  assert.deepEqual(merged.sessionOrder, ["s2", "s1"]);
  const reordered = mergeReadingState(base, stored, { ...incoming, expandedProjects: [], projectOrder: ["p3", "p1", "p2"], sessionOrder: ["s3", "s1", "s2"] });
  assert.deepEqual(reordered.expandedProjects, []);
  assert.deepEqual(reordered.projectOrder, ["p3", "p1", "p2"]);
  assert.deepEqual(reordered.sessionOrder, ["s3", "s1", "s2"]);
  assert.deepEqual(mergeReadingState(incoming, merged, incoming), merged);
});
test("a passive tab cannot undo a sidebar mode change, but switching back to Projects can", () => {
  const legacy = { version: 1, scope: "a".repeat(64), selection: null, reading: null };
  const issues = { ...legacy, issueSidebarActive: true };
  const projects = { ...legacy, issueSidebarActive: false };
  assert.deepEqual(mergeReadingState(legacy, issues, projects), issues);
  assert.deepEqual(mergeReadingState(issues, issues, projects), projects);
  assert.deepEqual(mergeReadingState(issues, projects, issues), projects);
});
test("a passive tab preserves the floating issue window size and an explicit reset clears it", () => {
  const base = { version: 1, scope: "a".repeat(64), selection: null, reading: null };
  const resized = { ...base, issueWindow: { width: 530, height: 600 } };
  const reset = { ...base, issueWindow: { width: null, height: null } };
  assert.deepEqual(mergeReadingState(base, resized, base), resized);
  assert.deepEqual(mergeReadingState(resized, resized, reset), reset);
});
test("shared reading storage can be saved again after another tab removes its cached entry", () => {
  const shared = fixture();
  const progress = new PageStateStorage(() => shared.storage, message => shared.warnings.push(message), READING_STATE_KEY, readingStateSchema);
  const value = { version: 1, scope: snapshot().scope, selection: snapshot().selection, reading: null };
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
  const panel = { panel: "files", lastPanel: "files", side: "right", width: null };
  const base = { version: 1, scope: "a".repeat(64), selection: null, reading: null,
    sessionPanelStates: [["one", panel], ["two", panel]], sessionFileStates: [first, second] };
  const changedFirst = [...first.slice(0, 4), { ...first[4], sidebarHidden: true }];
  const changedSecond = [...second.slice(0, 4), { files: [], activeFile: "" }];
  const moved = { ...panel, side: "left", width: 600 }, closed = { ...panel, panel: "" };
  const stored = { ...base, sessionPanelStates: [["one", moved], ["two", panel]], sessionFileStates: [changedFirst, second] };
  const incoming = { ...base, sessionPanelStates: [["one", panel], ["two", closed]], sessionFileStates: [first, changedSecond] };
  const merged = mergeReadingState(base, stored, incoming);
  assert.deepEqual(merged.sessionFileStates, [changedFirst, changedSecond]);
  assert.deepEqual(merged.sessionPanelStates, [["one", moved], ["two", closed]]);
  assert.equal(readingStateSchema.safeParse(merged).success, true);
});
test("pre-sync local markers cannot override server state or discard a private draft", () => {
  const f = fixture(), value = snapshot();
  f.entries.set(PAGE_STATE_KEY, JSON.stringify({ ...value, readResponses: [["session", "old"]], manualUnread: ["session"] }));
  assert.deepEqual(f.state.read(value.scope), value);
  assert.deepEqual(f.warnings, []);
});
test("malformed state is discarded silently and oversized writes explicitly clear the older draft", () => {
  const f = fixture();
  f.entries.set(PAGE_STATE_KEY, "{bad json");
  assert.equal(f.state.read("a".repeat(64)), null);
  assert.equal(f.entries.size, 0);
  assert.deepEqual(f.warnings, []);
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
  f.state.write({ ...snapshot(), query: "newer" });
  assert.equal(f.entries.size, 0);
  assert.equal(f.warnings.length, 1);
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
