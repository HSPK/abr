import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { BridgeStore } from "../store.js";
import { startServer } from "../server.js";
import type { BridgeEvent, Session, HistoryReadRequest } from "../protocol.js";

function session(id = "events-fixture", machineId = "machine-fixture"): Session {
  return {
    id, nativeSessionId: id, machineId, generation: "g", adapter: "extension",
    title: "Events", cwd: "/tmp", connected: false, activity: "unknown",
    updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  };
}

function event(sessionId: string, sequence: number, type: string, data: Record<string, unknown>, generation = "g"): BridgeEvent {
  return {
    id: randomUUID(), sessionId, generation, type,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString(),
    data,
  };
}

test("compact history, stable literal search, sync cursors and public details use indexed projections", () => {
  const store = new BridgeStore(":memory:");
  try {
    const s = session();
    store.putSession(s);
    const inserted = store.addEvents([
      event(s.id, 1, "user.message", { content: "用户 asked about needle 中文标点，测试" }),
      event(s.id, 2, "assistant.message", {
        content: "Visible ".repeat(500),
        reasoningText: "never public",
        encryptedContent: "never public",
      }),
      event(s.id, 3, "assistant.message", { content: "", toolRequests: [{ toolCallId: "blank-tool" }], reasoningBlocks: ["never public"] }),
      event(s.id, 4, "tool.execution_start", {
        toolCallId: "tool-1", toolName: "bash", arguments: JSON.stringify({ command: "echo needle", private: "already-redacted" }),
        detailsCaptured: true,
      }),
      event(s.id, 5, "tool.execution_complete", {
        toolCallId: "tool-1", success: true, output: "needle output",
        detailsCaptured: true,
      }),
      event(s.id, 6, "terminal.snapshot", { content: `${"term ".repeat(600)}terminal-search-needle`, cwd: "/tmp" }),
      event(s.id, 7, "user.message", { content: "Automated needle", isAutopilotContinuation: true }),
    ]);
    assert.equal(inserted, 7);

    const compact = store.history(s.id, { compact: true, visible: true, tail: true, limit: 10 });
    assert.equal(compact.events.length, 6);
    assert.equal(compact.highWatermark, compact.cursor);
    const assistant = compact.events.find((entry) => entry.event.type === "assistant.message");
    assert.equal(String(assistant?.event.data.content).length, 2048);
    assert.equal(assistant?.event.data.contentTruncated, true);
    assert.doesNotMatch(JSON.stringify(compact), /reasoning|encrypted|never public/);
    const tool = compact.events.find((entry) => entry.event.type === "tool.execution_start");
    assert.equal(tool?.event.data.hasToolDetails, true);
    assert.equal("arguments" in (tool?.event.data ?? {}), false);
    assert.match(String(tool?.event.data.argumentsPreview), /echo needle/);
    const terminal = compact.events.find((entry) => entry.event.type === "terminal.snapshot");
    assert.equal(String(terminal?.event.data.content).length, 2048);
    assert.equal(terminal?.event.data.contentTruncated, true);
    assert.equal(terminal?.event.data.fullContentLength, "term ".repeat(600).length + "terminal-search-needle".length);
    const autopilot = compact.events.find((entry) => entry.event.type === "user.message" && entry.event.data.isAutopilotContinuation === true);
    assert.equal(autopilot?.event.data.isAutopilotContinuation, true);

    const firstSearch = store.search(s.id, { q: "中文标点，测试", limit: 10 });
    assert.equal(firstSearch.events.length, 1);
    const snapshot = firstSearch.highWatermark;
    store.addEvent(event(s.id, 8, "user.message", { content: "new needle 中文标点，测试" }));
    assert.equal(store.search(s.id, { q: "中文标点，测试", snapshot, limit: 10 }).events.length, 1);
    assert.equal(store.search(s.id, { q: "中文标点，测试", after: snapshot, limit: 10 }).events.length, 1);
    assert.equal(store.search(s.id, { q: "never public", limit: 10 }).events.length, 0);
    const latestSearch = store.search(s.id, { q: "needle", limit: 2 });
    assert.deepEqual(latestSearch.events.map((entry) => entry.sequence), [7, 8]);
    assert.equal(latestSearch.hasEarlier, true);
    assert.equal(store.search(s.id, { q: "needle", limit: 2, tail: false }).events[0]?.sequence, 1);
    assert.equal(store.search(s.id, { q: "terminal-search-needle", limit: 10 }).events[0]?.event.type, "terminal.snapshot");
    assert.match(String(store.search(s.id, { q: "terminal-search-needle", limit: 10 }).events[0]?.event.data.searchPreview), /terminal-search-needle/);
    assert.match(String(store.search(s.id, { q: "needle output", limit: 10 }).events[0]?.event.data.searchPreview), /needle output/);

    const sync = store.sync(s.id, { after: 0, usersAfter: 0, q: "needle", searchAfter: 0, limit: 3 });
    assert.equal(sync.highWatermark, 8);
    assert.equal(sync.events.events.length, 3);
    assert.equal(sync.users.messages.length, 2);
    assert.ok(sync.search);
    assert.ok(sync.search.events.length > 0);

    const full = store.publicEvent(s.id, assistant!.event.id);
    assert.match(String(full?.event.data.content), /Visible Visible/);
    assert.doesNotMatch(JSON.stringify(full), /reasoning|encrypted|never public/);

    const details = store.toolDetails(s.id, "tool-1");
    assert.equal(details.status, "found");
    assert.match(details.stored?.tool.arguments ?? "", /echo needle/);
    assert.match(details.stored?.tool.output ?? "", /needle output/);
  } finally { store.close(); }
});

test("public projections search full allowed text and never leak private reasoning shapes", () => {
  const store = new BridgeStore(":memory:");
  try {
    const s = session("privacy-fixture");
    store.putSession(s);
    const poison = JSON.parse("{\"__proto__\":{\"polluted\":true},\"content\":\"safe proto text\"}") as Record<string, unknown>;
    const longContent = `${"a".repeat(40000)}tail-visible-needle`;
    store.addEvents([
      event(s.id, 1, "assistant.message", { content: "private phase secret", phase: "analysis" }),
      event(s.id, 2, "assistant.message", { content: [{ type: "thinking", text: "typed thinking secret" }, { type: "text", text: "public block needle" }] }),
      event(s.id, 3, "assistant.message", { content: longContent }),
      event(s.id, 4, "user.message", poison),
      event(s.id, 5, "user.message", { content: "literal 100%_ok back\\slash quote \" yes" }),
    ]);

    const serialized = JSON.stringify(store.history(s.id, { compact: true, visible: true, tail: true, limit: 10 }));
    assert.doesNotMatch(serialized, /private phase secret|typed thinking secret/);
    assert.doesNotMatch(JSON.stringify(store.history(s.id, { tail: true, limit: 10 })), /private phase secret|typed thinking secret/);
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
    assert.equal(store.search(s.id, { q: "tail-visible-needle", limit: 10 }).events.length, 1);
    assert.equal(store.search(s.id, { q: "100%_ok", limit: 10 }).events.length, 1);
    assert.equal(store.search(s.id, { q: "back\\slash", limit: 10 }).events.length, 1);
    assert.equal(store.search(s.id, { q: "quote \" yes", limit: 10 }).events.length, 1);
    assert.equal(store.search(s.id, { q: "private phase secret", limit: 10 }).events.length, 0);
    assert.equal(store.publicEvent(s.id, store.history(s.id, { tail: true, limit: 10 }).events[0]!.event.id)?.event.data.content, undefined);
  } finally { store.close(); }
});

test("projection cleanup follows external fixture deletes on a second SQLite connection", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "abr-event-cleanup-"));
  const dbPath = join(dir, "server.sqlite");
  context.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const store = new BridgeStore(dbPath);
  try {
    const s = session();
    store.putSession(s);
    store.addEvent(event(s.id, 1, "user.message", { content: "delete me" }));
    assert.equal(store.search(s.id, { q: "delete", limit: 10 }).events.length, 1);
    const second = new DatabaseSync(dbPath);
    try { second.exec("DELETE FROM events"); }
    finally { second.close(); }
    assert.equal(store.history(s.id, { compact: true }).events.length, 0);
    assert.equal(store.search(s.id, { q: "delete", limit: 10 }).events.length, 0);
  } finally { store.close(); }
});

test("literal search preserves original case, Unicode boundaries and late match snippets", () => {
  const store = new BridgeStore(":memory:");
  try {
    const s = session();
    store.putSession(s);
    store.addEvents([
      event(s.id, 1, "assistant.message", { content: `${"\u0130".repeat(40000)} MixedCase-Late-Needle` }),
      event(s.id, 2, "user.message", { content: "Emoji \u{1f600}a and punctuated Score-v2" }),
      event(s.id, 3, "assistant.message", { content: "Not public", phase: "Thinking" }),
    ]);
    const late = store.search(s.id, { q: "mixedcase-late-needle" });
    assert.equal(late.events.length, 1);
    assert.match(String(late.events[0]?.event.data.searchPreview), /MixedCase-Late-Needle/);
    assert.equal(store.search(s.id, { q: "\u{1f600}a" }).events.length, 1);
    assert.equal(store.search(s.id, { q: "core-v2" }).events.length, 1);
    assert.equal(store.search(s.id, { q: "core" }).events.length, 1);
    assert.doesNotMatch(JSON.stringify(store.history(s.id)), /Not public/);
  } finally { store.close(); }
});

test("SDK tool lifecycles span reconnects but explicit generations remain scoped", () => {
  const store = new BridgeStore(":memory:");
  try {
    const s = session();
    store.putSession(s);
    store.addEvents([
      event(s.id, 1, "tool.execution_start", { toolCallId: "reconnect-call", toolName: "view", arguments: "Original arguments" }, "old"),
      event(s.id, 2, "tool.execution_complete", { toolCallId: "reconnect-call", output: "Completed output", success: true }, "new"),
    ]);
    const merged = store.toolDetails(s.id, "reconnect-call").stored?.tool;
    assert.equal(merged?.arguments, "Original arguments");
    assert.equal(merged?.output, "Completed output");
    assert.equal(store.toolDetails(s.id, "reconnect-call", { generation: "new" }).stored?.tool.arguments, undefined);
    store.addEvent(event(s.id, 3, "tool.execution_complete", { toolCallId: "reconnect-call", agentId: "worker", output: "Subagent output" }, "new"));
    assert.equal(store.toolDetails(s.id, "reconnect-call").stored?.tool.output, "Completed output");
    assert.equal(store.toolDetails(s.id, "reconnect-call", { agentId: "worker" }).stored?.tool.output, "Subagent output");
  } finally { store.close(); }
});

test("projection upgrades retain recovered details, raw journals and browser sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "abr-projection-upgrade-"));
  const path = join(dir, "server.sqlite");
  let store = new BridgeStore(path);
  try {
    const s = session();
    store.putSession(s);
    const original = event(s.id, 1, "tool.execution_start", { toolCallId: "preserved-call", toolName: "view" });
    store.addEvent(original);
    store.cacheToolDetails(s.id, "g", { toolCallId: "preserved-call", arguments: "Recovered original arguments", output: "Recovered original output" });
    store.saveBrowserSession("cookie-hash", "credential-fingerprint", "2099-01-01T00:00:00.000Z");
    store.close();
    const previous = new DatabaseSync(path);
    previous.prepare("UPDATE store_meta SET value='previous' WHERE key='event_projection_version'").run();
    previous.close();
    store = new BridgeStore(path);
    assert.equal(store.pendingEvents()[0]?.id, original.id);
    assert.equal(store.toolDetails(s.id, "preserved-call").stored?.tool.output, "Recovered original output");
    assert.ok(store.validBrowserSession("cookie-hash", "credential-fingerprint"));
    assert.equal(store.addEvent(original), false);
    assert.equal(store.history(s.id).events.length, 1);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

test("tool detail endpoint reads native details dynamically without a persistent recovery cache", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "abr-tool-detail-"));
  const token = "t".repeat(64);
  const machineId = randomUUID();
  const s = { ...session(`${machineId}:extension:native`, machineId), nativeSessionId: "native", generation: "g2" };
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(service.server.address() as { port: number }).port}`;
  const socket = new WebSocket(`${base.replace("http:", "ws:")}/bridge/daemon`, { headers: { authorization: `Bearer ${token}` } });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.send(JSON.stringify({ type: "snapshot", machineId, sessions: [{ ...s, connected: true }] }));
  let requestedGeneration: string | undefined;
  let reads = 0;
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString()) as HistoryReadRequest;
    if (message.type !== "history-read-request" || message.query.operation !== "tool-details") return;
    reads++;
    requestedGeneration = message.generation;
    socket.send(JSON.stringify({
      type: "history-read-result", operation: message.query.operation,
      requestId: message.requestId,
      sessionId: message.sessionId,
      generation: message.generation,
      status: "ok",
      reply: {
        historyEpoch: "native-source",
        data: { status: "found", tool: {
          toolCallId: message.query.toolCallId, toolName: "bash", arguments: "echo recovered", output: `recovered output ${reads}`, recovered: true,
        } },
      },
    }));
  });
  const response = await fetch(`${base}/api/sessions/${encodeURIComponent(s.id)}/tool-calls/recover-call`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const body = await response.json() as { status: string; tool: { arguments?: string; output?: string; recovered?: boolean } | null };
  assert.equal(body.status, "found");
  assert.equal(body.tool?.arguments, "echo recovered");
  assert.equal(body.tool?.output, "recovered output 1");
  assert.equal(body.tool?.recovered, true);
  assert.equal(requestedGeneration, "g2");
  const fresh = await fetch(`${base}/api/sessions/${encodeURIComponent(s.id)}/tool-calls/recover-call`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(fresh.status, 200);
  assert.equal((await fresh.json() as { tool: { output: string } }).tool.output, "recovered output 2");
  const filtered = await fetch(`${base}/api/sessions/${encodeURIComponent(s.id)}/tool-calls/recover-call?generation=g1`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(filtered.status, 409);
  assert.throws(() => service.store.toolDetails(s.id, "recover-call"), /Persistent history is disabled/);
  socket.close();
});
