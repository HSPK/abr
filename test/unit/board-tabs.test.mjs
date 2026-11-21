import test from "node:test";
import assert from "node:assert/strict";
import { defaultBoardPreferences } from "../../web/src/features/boards/preferences.ts";
import { activeBoardTab, addBoardTab, removeBoardTab, defaultBoardWorkspace, boardWorkspaceSchema, MAX_BOARD_TABS } from "../../web/src/features/boards/tabs.ts";

test("legacy board settings migrate without losing custom views or changing project defaults", () => {
  const project = { ...defaultBoardPreferences(), query: "docs", expandedProjects: ["docs"], cards: [["session", { width: 440 }]] };
  assert.deepEqual(activeBoardTab(defaultBoardWorkspace(project)).preferences, project);
  const other = { ...project, grouping: "machine", layout: "columns" };
  const workspace = defaultBoardWorkspace(other);
  assert.equal(workspace.tabs[0].preferences.grouping, "project");
  assert.deepEqual(activeBoardTab(workspace).preferences, other);
  assert.equal(activeBoardTab(workspace).name, "Saved view");
  assert.equal(boardWorkspaceSchema.safeParse(workspace).success, true);
});

test("tab presets and preferences are independent and removing the active tab restores its neighbor", () => {
  let workspace = defaultBoardWorkspace();
  for (const type of ["machines", "status", "starred", "custom"]) workspace = addBoardTab(workspace, type, type, ` ${type} `);
  const byId = id => workspace.tabs.find(tab => tab.id === id);
  assert.equal(byId("machines").preferences.grouping, "machine");
  assert.equal(byId("status").preferences.layout, "columns");
  assert.equal(byId("status").preferences.grouping, "none");
  assert.equal(byId("starred").preferences.starredOnly, true);
  activeBoardTab(workspace).preferences.query = "custom filter";
  activeBoardTab(workspace).preferences.cards.push(["session", { collapsed: true }]);
  assert.ok(workspace.tabs.slice(0, -1).every(tab => tab.preferences.query === "" && tab.preferences.cards.length === 0));
  workspace = removeBoardTab(workspace, "custom");
  assert.equal(workspace.activeId, "starred");
  assert.throws(() => removeBoardTab(workspace, "projects"), /cannot be removed/);
  assert.throws(() => removeBoardTab(workspace, "missing"), /no longer exists/);
});

test("tab identities, names and saved state stay bounded and valid", () => {
  let workspace = defaultBoardWorkspace();
  assert.throws(() => addBoardTab(workspace, "projects", "custom", "Duplicate"), /already exists/);
  assert.throws(() => addBoardTab(workspace, "new", "custom", "  "));
  for (let i = 1; i < MAX_BOARD_TABS; i++) workspace = addBoardTab(workspace, `tab-${i}`, "custom", "Tab");
  assert.equal(boardWorkspaceSchema.safeParse(workspace).success, true);
  assert.throws(() => addBoardTab(workspace, "overflow", "custom", "Tab"), /Remove a tab/);
  for (const broken of [
    { ...workspace, activeId: "missing" },
    { ...workspace, tabs: [...workspace.tabs.slice(0, -1), workspace.tabs[0]] },
    { ...workspace, tabs: workspace.tabs.slice(1) },
  ]) assert.equal(boardWorkspaceSchema.safeParse(broken).success, false);
});
