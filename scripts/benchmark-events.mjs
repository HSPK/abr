#!/usr/bin/env node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { BridgeStore } from "../dist/storage/store.js";

const eventCount = numberArg("--events", 100000);
const samples = numberArg("--samples", 80);
const warmup = numberArg("--warmup", 10);
const outputDir = process.env.ERGA_BENCHMARK_DIR ?? process.env.ABR_BENCHMARK_DIR ?? "benchmark-results";
const chunkSize = numberArg("--chunk-size", eventCount);
const sessionId = "benchmark-session";
const generation = "g";
const startedAt = new Date().toISOString();
const tempDir = await mkdtemp(join(tmpdir(), "erga-event-benchmark-"));
const dbPath = join(tempDir, "server.sqlite");

const store = new BridgeStore(dbPath);
try {
  store.putSession({
    id: sessionId,
    nativeSessionId: sessionId,
    machineId: "benchmark-machine",
    generation,
    adapter: "extension",
    title: "Benchmark",
    cwd: "/tmp",
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
    activity: "idle",
    connected: false,
    updatedAt: startedAt,
  });

  const seedStart = performance.now();
  let added = 0;
  for (let start = 1; start <= eventCount; start += chunkSize) {
    const chunk = [];
    for (let i = start; i < Math.min(start + chunkSize, eventCount + 1); i++) chunk.push(makeEvent(i));
    added += store.addEvents(chunk);
  }
  const seedMs = performance.now() - seedStart;

  const queryAfter = Math.max(0, eventCount - 1000);
  const detailId = `tool-${Math.floor((eventCount - 2) / 2)}`;
  const cases = {
    "history-tail-compact": () => store.history(sessionId, { tail: true, limit: 200, visible: true, compact: true }),
    "history-tail-full": () => store.history(sessionId, { tail: true, limit: 200, visible: true }),
    "history-after-compact": () => store.history(sessionId, { after: queryAfter, limit: 200, visible: true, compact: true }),
    "user-index-tail": () => store.userMessages(sessionId, { tail: true, limit: 200 }),
    "search-literal": () => store.search(sessionId, { q: `needle-${eventCount - 100}`, limit: 100 }),
    "search-chinese": () => store.search(sessionId, { q: "中文标点，测试", limit: 100 }),
    "search-short-fallback": () => store.search(sessionId, { q: "用", limit: 100 }),
    "tool-detail": () => store.toolDetails(sessionId, detailId),
    "sync-live": () => store.sync(sessionId, { after: Math.max(0, eventCount - 500), usersAfter: Math.max(0, eventCount - 5000), q: "needle", searchAfter: Math.max(0, eventCount - 5000), limit: 200 }),
  };
  const measurements = Object.fromEntries(Object.entries(cases).map(([name, fn]) => [name, measure(fn)]));
  const compactPayload = Buffer.byteLength(JSON.stringify(cases["history-tail-compact"]()));
  const fullPayload = Buffer.byteLength(JSON.stringify(cases["history-tail-full"]()));
  const result = {
    startedAt,
    node: process.version,
    events: eventCount,
    added,
    seedMs: round(seedMs),
    seedEventsPerSecond: round(added / (seedMs / 1000)),
    samples,
    warmup,
    chunkSize,
    payloadBytes: {
      historyTailCompact: compactPayload,
      historyTailFull: fullPayload,
      compactVsFullRatio: round(compactPayload / fullPayload),
    },
    measurements,
    notes: {
      search: "Literal search uses public lower-case projection text. Selective queries with at least 3 chars use SQLite FTS5 trigram phrase MATCH plus exact instr verification; plain letter-only and 1-2 char queries use a session/snapshot-scoped instr() fallback.",
      database: dbPath,
    },
  };
  await mkdir(outputDir, { recursive: true });
  const outPath = join(outputDir, `events-benchmark-${Date.now()}.json`);
  await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ ...result, resultPath: outPath, notes: { ...result.notes, database: "temporary database removed after run" } }, null, 2));
} finally {
  store.close();
  await rm(tempDir, { recursive: true, force: true });
}

function makeEvent(i) {
  const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, i % 60, i % 1000)).toISOString();
  if (i % 10 === 0) {
    return {
      id: `event-${i}`,
      sessionId,
      generation,
      type: "user.message",
      timestamp,
      data: { content: `用户 request needle-${i} ${i % 97 === 0 ? "中文标点，测试" : ""}` },
    };
  }
  if (i % 3 === 0) {
    return {
      id: `event-${i}`,
      sessionId,
      generation,
      type: "assistant.message",
      timestamp,
      data: { content: `Assistant public answer ${i} ${"x".repeat(512)}`, reasoningText: "private reasoning must not index" },
    };
  }
  const toolCallId = `tool-${Math.floor(i / 2)}`;
  if (i % 3 === 1) {
    return {
      id: `event-${i}`,
      sessionId,
      generation,
      type: "tool.execution_start",
      timestamp,
      data: {
        toolCallId,
        toolName: i % 7 === 0 ? "view" : "bash",
        arguments: JSON.stringify({ command: `printf needle-${i}`, payload: "a".repeat(2048) }),
        detailsCaptured: true,
      },
    };
  }
  return {
    id: `event-${i}`,
    sessionId,
    generation,
    type: "tool.execution_complete",
    timestamp,
    data: {
      toolCallId,
      success: i % 19 !== 0,
      output: `result needle-${i} ${"b".repeat(2048)}`,
      error: i % 19 === 0 ? `failure needle-${i}` : undefined,
      detailsCaptured: true,
    },
  };
}

function measure(fn) {
  for (let i = 0; i < warmup; i++) fn();
  const durations = [];
  let bytes = 0;
  for (let i = 0; i < samples; i++) {
    const started = performance.now();
    const value = fn();
    durations.push(performance.now() - started);
    bytes += Buffer.byteLength(JSON.stringify(value));
  }
  durations.sort((left, right) => left - right);
  return {
    p50Ms: round(percentile(durations, 0.5)),
    p95Ms: round(percentile(durations, 0.95)),
    maxMs: round(durations.at(-1) ?? 0),
    avgBytes: Math.round(bytes / samples),
  };
}

function percentile(values, percentileValue) {
  return values[Math.min(values.length - 1, Math.floor(values.length * percentileValue))] ?? 0;
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function numberArg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = Number(process.argv[index + 1]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${name}`);
  return value;
}
