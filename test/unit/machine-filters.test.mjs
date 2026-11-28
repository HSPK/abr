import test from "node:test";
import assert from "node:assert/strict";
import { filterMachines, SessionInventory } from "../../web/src/domain/model.ts";
import { createGlobalSearchActions } from "../../web/src/features/global-search/actions.ts";

const session = (id, machineId, changes = {}) => ({
  id, nativeSessionId: id, title: id, machineId, adapter: "extension", pid: 1,
  connected: true, activity: "idle", cwd: "/workspace",
  capabilities: { prompt: true }, ...changes,
});

test("machine filters combine literal case-insensitive names, IDs and daemon state without changing order", () => {
  const machines = [
    { id: "Alpha-01", sessions: 3, connected: true },
    { id: "node[42]", hostname: "Build-Runner", sessions: 2, connected: true },
    { id: "Alpha-02", sessions: 1, connected: false },
  ];
  assert.deepEqual(filterMachines(machines), machines);
  assert.deepEqual(filterMachines(machines, { query: " ALPHA " }), [machines[0], machines[2]]);
  assert.deepEqual(filterMachines(machines, { query: "alpha", status: "offline" }), [machines[2]]);
  assert.deepEqual(filterMachines(machines, { status: "online" }), machines.slice(0, 2));
  assert.deepEqual(filterMachines(machines, { query: "[42]" }), [machines[1]]);
  assert.deepEqual(filterMachines(machines, { query: ".*" }), []);
  assert.deepEqual(filterMachines(machines, { query: " BUILD-runner " }), [machines[1]]);
  assert.deepEqual(filterMachines([], { status: "offline" }), []);
  assert.throws(() => filterMachines(machines, { status: "unknown" }), TypeError);
  assert.deepEqual(machines.map((machine) => machine.id), ["Alpha-01", "node[42]", "Alpha-02"]);
});

test("inventory caches canonical primary machine groups until its snapshot is replaced", () => {
  let identityReads = 0;
  const primary = session("sdk", "machine-a");
  Object.defineProperty(primary, "machineId", { enumerable: true, get() { identityReads++; return "machine-a"; } });
  const sessions = [
    primary,
    session("terminal", "machine-a", { adapter: "herdr" }),
    session("archive", "machine-a", { connected: false }),
    session("other", "machine-b", { connected: false }),
  ];
  const registry = [{ id: "machine-a", connected: true }, { id: "machine-b", connected: false }];
  const inventory = new SessionInventory(sessions, registry);
  assert.deepEqual(inventory.machineGroups, [
    { ...registry[0], sessions: 2, connectedSessions: 1 },
    { ...registry[1], sessions: 1, connectedSessions: 0 },
  ]);
  const groups = inventory.machineGroups;
  const reads = identityReads;
  for (let index = 0; index < 10; index++) {
    assert.equal(inventory.machineGroups, groups);
    assert.deepEqual(filterMachines(groups, { query: "MACHINE-A", status: "online" }), [groups[0]]);
  }
  assert.equal(identityReads, reads);
  const updated = new SessionInventory(sessions.map((entry) => ({ ...entry, connected: false })));
  assert.equal(updated.machineGroups.every((machine) => !machine.connected), true);
  assert.deepEqual(new SessionInventory().machineGroups, []);
});

test("independent registry retains empty daemons and separates daemon from session connections", () => {
  const sessions = [
    session("archived", "machine-a", { connected: false }),
    session("sdk", "machine-b"),
    session("terminal", "machine-b", { adapter: "tmux" }),
  ];
  const registry = [
    { id: "machine-a", hostname: "Review node", connected: true, lastSeenAt: "2026-09-15T12:00:00.000Z" },
    { id: "machine-b", connected: false },
    { id: "machine-empty", hostname: "Build runner", connected: true },
  ];
  const inventory = new SessionInventory(sessions, registry);
  assert.deepEqual(inventory.machines, ["machine-a", "machine-b", "machine-empty"]);
  assert.deepEqual(inventory.machineGroups, [
    { ...registry[2], sessions: 0, connectedSessions: 0 },
    { ...registry[0], sessions: 1, connectedSessions: 0 },
    { ...registry[1], sessions: 1, connectedSessions: 1 },
  ]);
  assert.equal(inventory.onlineMachines, 2);
  assert.equal(inventory.sessionMachineCount, 2);
  assert.deepEqual(inventory.filter({ machine: "machine-empty" }), []);
  assert.equal(inventory.machineById.get("machine-empty"), inventory.machineGroups[0]);
  assert.equal(registry[0].sessions, undefined);
  const changed = new SessionInventory(sessions, registry.map((machine) => ({ ...machine, connected: false })));
  assert.equal(changed.onlineMachines, 0);
  assert.equal(inventory.onlineMachines, 2);
});

test("session hostname search is cached and changes only with the registry snapshot", () => {
  const entries = [session("sdk", "machine-a"), session("terminal", "machine-a", { adapter: "herdr" }),
    session("archive", "machine-b", { connected: false })];
  let name = "Build node [42]", reads = 0;
  const machine = { id: "machine-a", connected: true, get hostname() { reads++; return name; } };
  const registry = [machine, { id: "machine-b", connected: false, hostname: "Review node" },
    { id: "empty", connected: true, hostname: "Empty host" }];
  const inventory = new SessionInventory(entries, registry);
  const captured = reads;
  for (let index = 0; index < 10; index++) {
    assert.deepEqual(inventory.filter({ query: "BUILD [42] sdk" }), [entries[0]]);
    assert.deepEqual(inventory.filter({ query: "build", source: "herdr" }, true), [entries[1]]);
    assert.deepEqual(inventory.filter({ query: "review", status: "offline" }), [entries[2]]);
    assert.deepEqual(inventory.filter({ query: "empty" }), []);
  }
  assert.equal(reads, captured);
  name = "Renamed node";
  assert.deepEqual(inventory.filter({ query: "renamed" }), []);
  const updated = new SessionInventory(entries, registry);
  assert.deepEqual(updated.filter({ query: "renamed" }), [entries[0]]);
  assert.deepEqual(updated.filter({ query: "build" }), []);
  assert.equal(updated.sessionMachineCount, 2);
  assert.equal(new SessionInventory([entries[0]], registry).sessionMachineCount, 1);
  assert.equal(new SessionInventory([], registry).sessionMachineCount, 0);
});

test("global search shares the machine snapshot without rescanning the registry or losing aliases", () => {
  let reads = 0;
  const machines = [
    { id: "empty", connected: true, hostname: "Empty runner" },
    { get id() { reads++; return "machine-a"; }, connected: true, hostname: "Build node [42]" },
  ];
  const entries = [session("sdk", "machine-a", { capabilities: { read: true, prompt: true } }),
    session("alias", "machine-a", { machineName: "My runner", capabilities: { read: true, prompt: true } }),
    session("orphan", "unknown", { capabilities: { read: true, prompt: true } })];
  const state = { sessions: entries, machineRegistry: machines, recentSessions: ["alias"],
    inventory: new SessionInventory(entries, machines) };
  const search = createGlobalSearchActions({ state });
  const captured = reads;
  assert.deepEqual(search.globalSessions("build node [42]").map(item => [item.id, item.machine]),
    [["alias", "My runner"], ["sdk", "Build node [42]"]]);
  assert.deepEqual(search.globalSessions("empty"), []);
  assert.equal(search.globalSessions("unknown")[0].machine, "unknown");
  assert.equal(reads, captured);
  state.machineRegistry = [{ id: "machine-a", connected: false, hostname: "Renamed runner" }];
  state.inventory = new SessionInventory(entries, state.machineRegistry);
  assert.deepEqual(search.globalSessions("build node"), []);
  assert.deepEqual(search.globalSessions("renamed").map(item => item.id), ["alias", "sdk"]);
  assert.equal(search.globalSessions("renamed").find(item => item.id === "sdk").machine, "Renamed runner");
});
