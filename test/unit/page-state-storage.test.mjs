import test from "node:test";
import assert from "node:assert/strict";
import { PAGE_STATE_KEY, PageStateStorage } from "../../web/src/app/page-state-storage.ts";
import { defaultBoardPreferences } from "../../web/src/features/boards/preferences.ts";
import { defaultBoardWorkspace, addBoardTab } from "../../web/src/features/boards/tabs.ts";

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
  return { entries, warnings, storage, state: new PageStateStorage(() => storage, message => warnings.push(message)) };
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
test("boards page restores without changing the saved session or draft", () => {
  const f = fixture(), value = { ...snapshot(), page: "boards" };
  f.state.write(value);
  assert.deepEqual(f.state.read(value.scope), value);
});
test("board preferences round-trip within login scope and legacy snapshots remain valid", () => {
  const f = fixture();
  const boardPreferences = { ...defaultBoardPreferences(), layout: "columns", grouping: "machine", sort: "name", query: "api",
    cards: [["session", { collapsed: true, expanded: true, height: 400, width: 480 }]], expandedProjects: ["open-project"], collapsedGroups: ["project"], order: ["session"] };
  const value = { ...snapshot(), page: "boards", boardPreferences };
  f.state.write(value);
  assert.deepEqual(f.state.read(value.scope), value);
  assert.equal(f.state.read("b".repeat(64)), null);
  f.state.write(snapshot());
  assert.equal(f.state.read(value.scope).boardPreferences, undefined);
});

test("legacy board preferences adopt collapsed projects without losing drafts or existing preferences", () => {
  const f = fixture();
  const { projectsCollapsed, expandedProjects, ...legacy } = defaultBoardPreferences();
  const value = { ...snapshot(), page: "boards", boardPreferences: { ...legacy, sort: "name", collapsedGroups: ["project"] } };
  f.entries.set(PAGE_STATE_KEY, JSON.stringify(value));
  const restored = f.state.read(value.scope);
  assert.deepEqual(restored.drafts, value.drafts);
  assert.deepEqual(restored.selection, value.selection);
  assert.deepEqual(restored.boardPreferences, { ...value.boardPreferences, projectsCollapsed: true, expandedProjects: [] });
  assert.deepEqual(f.warnings, []);
});

test("multiple board tabs persist within the login scope without changing session drafts", () => {
  const f = fixture();
  const boardWorkspace = addBoardTab(defaultBoardWorkspace(), "status", "status", "Operations");
  boardWorkspace.tabs[1].preferences.query = "api";
  const value = { ...snapshot(), page: "boards", boardWorkspace };
  f.state.write(value);
  assert.deepEqual(f.state.read(value.scope), value);
  assert.equal(f.state.read("b".repeat(64)), null);
});
