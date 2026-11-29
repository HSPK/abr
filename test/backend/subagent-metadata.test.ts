import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compactPublicEvent, projectEvent, publicEvent } from "../../dist/history/event-public.js";
import { BridgeStore } from "../../dist/storage/store.js";
import type { BridgeEvent, Session } from "../../dist/protocol.js";

function event(type: string, data: Record<string, unknown>): BridgeEvent {
  return { id: randomUUID(), sessionId: "subagent-fixture", generation: "g", timestamp: "2026-09-13T00:00:00.000Z", type, data };
}

const agent = {
  agentId: "worker-a", agentName: "research", agentDisplayName: "API investigator",
  agentDescription: "Inspect documented APIs", parentId: "parent-worker", parentToolCallId: "launch-a",
};

test("compact messages and tools preserve explicit subagent identity and distinct parent identifiers", () => {
  for (const [type, data] of [
    ["assistant.message", { ...agent, content: "Public response", reasoningText: "hidden reasoning" }],
    ["user.message", { ...agent, content: "Assigned public task", encryptedContent: "hidden encrypted" }],
    ["tool.execution_start", { ...agent, toolCallId: "child-tool", toolName: "view", arguments: "public args" }],
    ["tool.execution_complete", { ...agent, toolCallId: "child-tool", success: true, output: "public output" }],
  ] as const) {
    const projection = projectEvent(event(type, data));
    for (const [field, value] of Object.entries(agent)) assert.equal(projection.compactEvent.data[field], value, `${type}: ${field}`);
    assert.doesNotMatch(JSON.stringify(projection), /hidden reasoning|hidden encrypted/);
    if (type === "user.message") assert.equal(projection.isUserIndex, false);
  }
  for (const data of [{ content: "Root" }, { content: "Unknown child", agentId: "worker-unknown" }]) {
    const compact = projectEvent(event("assistant.message", data)).compactEvent;
    assert.equal(compact.data.agentName, undefined);
    assert.equal(compact.data.agentDescription, undefined);
    assert.equal(compact.data.status, undefined);
  }
});

test("native lifecycle compact data preserves completion, cancellation and failure rather than inferring tool success", () => {
  const lifecycle = [
    event("subagent.started", { ...agent, toolCallId: "launch-a", executionMode: "background", resumable: false, prompt: "hidden prompt" }),
    event("subagent.configured", { agentId: "worker-a", model: "fixture-model", multiTurn: true, contextTier: "default", reasoningEffort: "high" }),
    event("subagent.completed", { ...agent, toolCallId: "launch-a", cancelled: true, durationMs: 123 }),
    event("subagent.failed", { ...agent, toolCallId: "launch-a", error: "Token token=fixture-secret", stack: "hidden stack" }),
    event("subagent.selected", { agentName: "custom-root", agentDisplayName: "Custom root", tools: ["hidden tool list"] }),
    event("subagent.deselected", { prompt: "hidden prompt" }),
  ];
  const compact = lifecycle.map((entry) => projectEvent(entry).compactEvent);
  assert.equal(compact[0]?.data.toolCallId, "launch-a");
  assert.equal(compact[0]?.data.executionMode, "background");
  assert.equal(compact[1]?.data.multiTurn, true);
  assert.equal(compact[1]?.data.reasoningEffort, "high");
  assert.equal(compact[2]?.data.cancelled, true);
  assert.equal(compact[2]?.data.durationMs, 123);
  assert.equal(compact[3]?.data.error, "Token token=[redacted]");
  assert.equal(compact[4]?.data.agentId, undefined);
  assert.equal(compact[4]?.data.status, undefined);
  assert.deepEqual(compact[5]?.data, {});
  assert.doesNotMatch(JSON.stringify(compact), /hidden|fixture-secret/);
  const launch = projectEvent(event("tool.execution_complete", { toolCallId: "launch-a", toolName: "task", success: true })).compactEvent;
  assert.equal(launch.type, "tool.execution_complete");
  assert.equal(launch.data.agentId, undefined);
  assert.equal(launch.data.agentName, undefined);
});

test("public metadata strings are bounded, redacted, type checked and never extracted from private data", () => {
  const projected = projectEvent(event("subagent.failed", {
    agentId: "worker-a", toolCallId: "launch", agentName: "n".repeat(1000),
    agentDisplayName: "Bearer fixture-secret", agentDescription: "d".repeat(10000), parentId: ["hidden parent"],
    parentToolCallId: "p".repeat(300), error: "e".repeat(10000), durationMs: -1,
    reasoningText: "hidden reasoning", encryptedContent: "hidden encrypted", result: { agentName: "hidden inferred name" },
  }));
  for (const entry of [projected.event, projected.compactEvent]) {
    assert.equal(String(entry.data.agentName).length, 512);
    assert.equal(entry.data.agentDisplayName, "Bearer [redacted]");
    assert.equal(String(entry.data.agentDescription).length, 4096);
    assert.equal(String(entry.data.error).length, 4096);
    assert.equal(entry.data.parentId, undefined);
    assert.equal(entry.data.parentToolCallId, undefined);
    assert.equal(entry.data.durationMs, undefined);
    assert.doesNotMatch(JSON.stringify(entry), /hidden|fixture-secret/);
  }
  const privateMessage = projectEvent(event("assistant.message", { ...agent, content: "hidden analysis", phase: "analysis" }));
  assert.equal(privateMessage.visible, false);
  assert.equal(privateMessage.compactEvent.data.agentName, "research");
  assert.doesNotMatch(JSON.stringify(privateMessage), /hidden analysis/);
  assert.equal(publicEvent(event("assistant.message", { content: "Public", agentName: { name: "not a string" } })).data.agentName, undefined);
  for (const agentId of ["", " ", "a".repeat(257), null, { type: "reasoning" }]) {
    assert.throws(() => projectEvent(event("user.message", { content: "Not root", agentId })), /refusing root attribution/);
  }
  const bounded = compactPublicEvent(event("assistant.message", { content: "Public", agentName: "n".repeat(1000) }));
  assert.equal(String(bounded.data.agentName).length, 512);
});

for (const version of ["7", "8", "9"]) test(`v${version} compact metadata backfill preserves terminal FTS bytes, raw journal, auth and recovered details`, async () => {
  const directory = await mkdtemp(join(process.cwd(), ".abr-subagent-metadata-"));
  const path = join(directory, "store.sqlite");
  let store = new BridgeStore(path);
  try {
    const s: Session = {
      id: "subagent-fixture", nativeSessionId: "subagent-fixture", machineId: "machine-fixture", generation: "g",
      adapter: "extension", title: "Subagents", cwd: process.cwd(), connected: false, activity: "unknown",
      updatedAt: "2026-09-13T00:00:00.000Z",
      capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
    };
    store.putSession(s);
    const entries = [
      event("terminal.snapshot", { content: `${"terminal ".repeat(20000)}preserved-terminal-needle` }),
      event("subagent.started", { ...agent, toolCallId: "launch-a", executionMode: "background" }),
      event("assistant.message", { ...agent, content: "Public response" }),
      event("tool.execution_start", { ...agent, toolCallId: "child-tool", toolName: "view" }),
    ];
    store.addEvents(entries);
    store.acknowledge(entries[0]!.id);
    store.saveBrowserSession("cookie-hash", "credential-fingerprint", "2099-01-01T00:00:00.000Z");
    store.cacheToolDetails(s.id, "g", { toolCallId: "child-tool", agentId: "worker-a", output: "Recovered output" });
    store.close();
    const before = new DatabaseSync(path);
    const rawRows = before.prepare("SELECT sequence,id,body,delivered FROM events ORDER BY sequence").all();
    const ftsBytes = before.prepare("SELECT id,hex(block) AS bytes FROM event_search_data ORDER BY id").all();
    const terminal = before.prepare("SELECT * FROM event_projection WHERE type='terminal.snapshot'").get();
    before.exec("DELETE FROM store_meta WHERE key='event_agent_metadata_version'");
    before.prepare("UPDATE store_meta SET value=? WHERE key='event_projection_version'").run(version);
    before.exec(`UPDATE event_projection SET compact_body=json_remove(compact_body,
      '$.data.agentName','$.data.agentDisplayName','$.data.agentDescription','$.data.parentId','$.data.parentToolCallId')
      WHERE type<>'terminal.snapshot'`);
    before.close();
    store = new BridgeStore(path);
    const compact = store.history(s.id, { compact: true, limit: 10 }).events;
    for (const entry of compact.filter((entry) => entry.event.type !== "terminal.snapshot")) {
      assert.equal(entry.event.data.agentName, "research");
      assert.equal(entry.event.data.agentDisplayName, "API investigator");
      assert.equal(entry.event.data.parentId, "parent-worker");
    }
    assert.equal(store.toolDetails(s.id, "child-tool", { agentId: "worker-a" }).stored?.tool.output, "Recovered output");
    assert.ok(store.validBrowserSession("cookie-hash", "credential-fingerprint"));
    assert.equal(store.search(s.id, { q: "terminal terminal" }).events.length, 1);
    const after = new DatabaseSync(path);
    assert.deepEqual(after.prepare("SELECT sequence,id,body,delivered FROM events ORDER BY sequence").all(), rawRows);
    assert.deepEqual(after.prepare("SELECT id,hex(block) AS bytes FROM event_search_data ORDER BY id").all(), ftsBytes);
    assert.deepEqual(after.prepare("SELECT * FROM event_projection WHERE type='terminal.snapshot'").get(), terminal);
    assert.equal(after.prepare("SELECT value FROM store_meta WHERE key='event_agent_metadata_version'").get()?.value, "1");
    assert.equal(after.prepare("SELECT value FROM store_meta WHERE key='event_projection_version'").get()?.value, "9");
    after.close();
    store.close();
    store = new BridgeStore(path);
    assert.deepEqual(store.history(s.id, { compact: true, limit: 10 }).events, compact);
    assert.deepEqual(compactPublicEvent(publicEvent(entries[2]!)), compact[2]?.event);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("compatible projection upgrades reindex changed public nonterminal text without rebuilding terminal search", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".abr-subagent-upgrade-"));
  const path = join(directory, "store.sqlite");
  let store = new BridgeStore(path);
  try {
    const terminal = event("terminal.snapshot", { content: "Stable terminal needle" });
    const assistant = event("assistant.message", { content: "Current public response", ...agent });
    store.addEvents([terminal, assistant]);
    store.close();
    const previous = new DatabaseSync(path);
    previous.exec("UPDATE store_meta SET value='8' WHERE key='event_projection_version'");
    const row = previous.prepare("SELECT sequence,search_text FROM event_projection WHERE id=?").get(assistant.id)!;
    previous.prepare("INSERT INTO event_search(event_search,rowid,search_text) VALUES('delete',?,?)").run(row.sequence!, row.search_text!);
    previous.prepare("INSERT INTO event_search(rowid,search_text) VALUES(?,?)").run(row.sequence!, "obsolete private text");
    previous.prepare("UPDATE event_projection SET search_text='obsolete private text',visible=0 WHERE id=?").run(assistant.id);
    previous.exec(`CREATE TRIGGER preserve_terminal_projection BEFORE UPDATE ON event_projection
      WHEN OLD.type='terminal.snapshot' BEGIN SELECT RAISE(ABORT, 'Terminal projection must not be rebuilt'); END`);
    previous.close();
    store = new BridgeStore(path);
    assert.equal(store.search(assistant.sessionId, { q: "obsolete private" }).events.length, 0);
    assert.equal(store.search(assistant.sessionId, { q: "current public" }).events[0]?.event.id, assistant.id);
    assert.equal(store.search(assistant.sessionId, { q: "stable terminal" }).events[0]?.event.id, terminal.id);
    assert.equal(store.history(assistant.sessionId, { compact: true, visible: true }).events.length, 2);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
