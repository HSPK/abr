import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compactPublicEvent, projectEvent } from "../../dist/history/event-public.js";
import { sessionMetadataSchema, sessionSchema, wireSchema, type BridgeEvent } from "../../dist/protocol.js";
import { BridgeStore } from "../../dist/storage/store.js";

function event(type: string, data: Record<string, unknown>): BridgeEvent {
  return { id: randomUUID(), sessionId: "session", generation: "g", type, timestamp: new Date().toISOString(), data };
}

test("usage metadata rejects fabricated numeric values and strips unapproved fields", () => {
  const reportedAt = new Date().toISOString();
  const metadata = sessionMetadataSchema.parse({ usage: {
    context: { currentTokens: 10, tokenLimit: 100, reportedAt, prompt: "private" },
    lastCall: { inputTokens: 0, reportedAt, secret: "private" },
  } });
  assert.doesNotMatch(JSON.stringify(metadata), /private/);
  for (const tokenLimit of [0, -1, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(sessionMetadataSchema.safeParse({ usage: { context: { currentTokens: 10, tokenLimit, reportedAt } } }).success, false);
  }
});

test("bridge detachment keeps its distinct type and reason through public projections", () => {
  const projected = projectEvent(event("bridge.detached", { reason: "extension_stop" }));
  assert.equal(projected.event.type, "bridge.detached");
  assert.equal(projected.compactEvent.type, "bridge.detached");
  assert.equal(projected.compactEvent.data.reason, "extension_stop");
  assert.equal(projected.isUserIndex, false);
});

test("compact lifecycle reads restore omitted legacy reasons without rewriting stored records", () => {
  const home = mkdtempSync(join(tmpdir(), "abr-lifecycle-projection-"));
  const path = join(home, "store.sqlite");
  const store = new BridgeStore(path);
  const database = new DatabaseSync(path);
  try {
    store.addEvents([
      event("session.shutdown", { shutdownType: "extension_stop" }),
      event("session.shutdown", { shutdownType: "error", errorReason: "Recorded failure", modelMetrics: { private: "not compact metadata" } }),
      event("bridge.detached", { reason: "extension_stop" }),
      event("session.title_changed", { title: "Recorded title" }),
    ]);
    database.exec("UPDATE event_projection SET compact_body=json_set(compact_body,'$.data',json('{}'))");
    const before = database.prepare("SELECT body,compact_body FROM events JOIN event_projection USING(sequence) ORDER BY sequence").all();
    const first = store.history("session", { compact: true, limit: 2 });
    assert.equal(first.events[0]?.event.data.shutdownType, "extension_stop");
    assert.equal(first.events[1]?.event.data.errorReason, "Recorded failure");
    assert.equal(first.events[1]?.event.data.modelMetrics, undefined);
    assert.equal(first.hasMore, true);
    const next = store.history("session", { compact: true, after: first.cursor, limit: 2 });
    assert.equal(next.events[0]?.event.data.reason, "extension_stop");
    assert.equal(next.events[1]?.event.data.title, "Recorded title");
    assert.deepEqual(database.prepare("SELECT body,compact_body FROM events JOIN event_projection USING(sequence) ORDER BY sequence").all(), before);
  } finally {
    database.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("public and compact messages/tools retain bounded captured sender fields only", () => {
  for (const type of ["user.message", "assistant.message", "tool.execution_start", "tool.execution_complete"]) {
    const projected = projectEvent(event(type, {
      content: "Public reply", toolCallId: "tool", model: "model-a", modelName: "Model A",
      user: { login: "octocat", displayName: "d".repeat(1000), host: "github.com", token: "never-expose" },
      reasoningText: "never-expose",
    }));
    for (const entry of [projected.event, projected.compactEvent]) {
      assert.equal(entry.data.model, "model-a");
      assert.equal(entry.data.modelName, "Model A");
      assert.deepEqual(entry.data.user, { login: "octocat", displayName: "d".repeat(256), host: "github.com" });
      assert.doesNotMatch(JSON.stringify(entry), /never-expose/);
    }
  }
  const changed = projectEvent(event("session.model_change", { model: "next", modelName: "Next", newModel: "next", previousModel: "old", source: "command" }));
  assert.equal(changed.compactEvent.data.newModel, "next");
  assert.equal(changed.compactEvent.data.previousModel, "old");
  const child = projectEvent(event("subagent.configured", { agentId: "child", model: "child-model", modelName: "Child Model" }));
  assert.equal(child.compactEvent.data.modelName, "Child Model");
});

test("malformed sender metadata cannot leak through compact or full projection", () => {
  for (const user of ["fake", { login: "../outside", host: "github.com" }, { login: "octocat", host: "https://github.com" }, { login: "a".repeat(129) }]) {
    const projected = projectEvent(event("assistant.message", { content: "Visible", user, modelName: "not tied to any model", model: {} }));
    for (const entry of [projected.event, projected.compactEvent]) {
      assert.equal(entry.data.user, undefined);
      assert.equal(entry.data.model, undefined);
      assert.equal(entry.data.modelName, undefined);
    }
  }
  const compact = compactPublicEvent(event("assistant.message", {
    content: "Visible", model: "m".repeat(2000), modelName: "n".repeat(2000),
    user: { login: "octocat", displayName: "token=secret-value", host: "github.com", avatarUrl: "https://untrusted.invalid" },
  }));
  assert.equal(String(compact.data.model).length, 512);
  assert.equal(String(compact.data.modelName).length, 512);
  assert.equal((compact.data.user as { displayName: string }).displayName, "token=[redacted]");
  assert.doesNotMatch(JSON.stringify(compact), /untrusted|secret-value/);
  assert.equal(sessionMetadataSchema.safeParse({ user: { login: "../invalid" } }).success, false);
  assert.equal(wireSchema.safeParse({ type: "session-metadata", sessionId: "session", generation: "g", metadata: {}, nativeSessionId: "retarget" }).success, false);
});

test("session persistence and history never fill uncaptured events with the latest model or user", () => {
  const store = new BridgeStore(":memory:");
  try {
    const session = sessionSchema.parse({
      id: "session", nativeSessionId: "native", machineId: "machine", generation: "g", adapter: "extension",
      title: "Metadata fixture", cwd: process.cwd(), activity: "idle", connected: true, updatedAt: new Date().toISOString(),
      capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
      user: { login: "current", host: "github.com" }, model: "current-model", modelName: "Current",
    });
    store.putSession(session);
    store.addEvents([
      event("assistant.message", { content: "Legacy" }),
      event("assistant.message", { content: "Captured", model: "older-model", user: { login: "previous", host: "github.com" } }),
      event("assistant.message", { content: "Unknown child", agentId: "child" }),
    ]);
    assert.deepEqual(store.getSession("session"), session);
    const page = store.history("session", { compact: true });
    assert.equal(page.events[0]?.event.data.model, undefined);
    assert.equal(page.events[0]?.event.data.user, undefined);
    assert.equal(page.events[1]?.event.data.model, "older-model");
    assert.equal(page.events[2]?.event.data.model, undefined);
    assert.equal(page.events[2]?.event.data.user, undefined);
  } finally { store.close(); }
});
