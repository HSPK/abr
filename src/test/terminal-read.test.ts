import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { TerminalReader, plainTerminalText, validateTerminalSession } from "../terminal-read.js";
import { HttpError } from "../http.js";
import { terminalReadResultSchema, wireSchema, type Session, type TerminalAdapter } from "../protocol.js";
import { randomUUID } from "node:crypto";

function session(id = "pane", adapter: "tmux" | "herdr" | "process" | "extension" = "tmux"): Session {
  return {
    id: `machine:${adapter}:${id}`, machineId: "machine", nativeSessionId: id, generation: "generation",
    adapter, title: "Test terminal", cwd: process.cwd(), connected: true, activity: "idle",
    capabilities: { read: true, terminal: true, prompt: false, interrupt: false },
    updatedAt: new Date().toISOString(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("terminal reads coalesce, cache in memory, expire and bound sanitized content", async () => {
  let now = 10000;
  let reads = 0;
  let target = session();
  const release = deferred<string>();
  const adapter: TerminalAdapter = {
    name: "tmux", async discover() { return [target]; },
    async read() { reads++; return reads === 1 ? release.promise : "fresh"; },
    async send() {}, async interrupt() {},
  };
  const reader = new TerminalReader((id, generation) => ({
    session: validateTerminalSession(target, id, generation, "machine"), adapter,
  }), { now: () => now });
  try {
    const first = reader.read(target.id, target.generation);
    const duplicate = reader.read(target.id, target.generation);
    await sleep(0);
    assert.equal(reads, 1);
    release.resolve(`\x1b[31m${"x".repeat(70000)}\x1b[0m\x07`);
    const [one, two] = await Promise.all([first, duplicate]);
    assert.deepEqual(one, two);
    assert.equal(one.content, "x".repeat(65536));
    assert.equal(one.truncated, true);
    assert.equal(one.capturedAt, new Date(now).toISOString());
    one.content = "caller mutation";
    assert.equal((await reader.read(target.id, target.generation)).content.length, 65536);
    assert.equal(reads, 1);
    target = { ...target, generation: "new" };
    await assert.rejects(reader.read(target.id, "generation"), /generation changed/);
    target = { ...target, generation: "generation", connected: false };
    await assert.rejects(reader.read(target.id, target.generation), /offline/);
    target = { ...target, connected: true };
    now += 1001;
    assert.equal((await reader.read(target.id, target.generation)).content, "fresh");
    assert.equal(reads, 2);
    reader.invalidate(target.id);
    await reader.read(target.id, target.generation);
    assert.equal(reads, 3);
  } finally { reader.close(); }
  await assert.rejects(reader.read(target.id, target.generation), /closed/);
});

test("read validation rejects wrong source, ownership, capabilities and generation", () => {
  const target = session();
  for (const adapter of ["process", "extension"] as const) {
    const wrong = session("pane", adapter);
    assert.throws(() => validateTerminalSession(wrong, wrong.id, wrong.generation), /tmux or herdr/);
  }
  assert.throws(() => validateTerminalSession(undefined, target.id, target.generation), /not found/);
  assert.throws(() => validateTerminalSession(target, target.id, target.generation, "another"), /owned/);
  assert.throws(() => validateTerminalSession({ ...target, nativeSessionId: "arbitrary-path" }, target.id, target.generation), /owned/);
  assert.throws(() => validateTerminalSession({ ...target, capabilities: { ...target.capabilities, read: false } }, target.id, target.generation), /readable/);
  assert.throws(() => validateTerminalSession(target, target.id, "stale"), /generation changed/);
  assert.equal(validateTerminalSession(session("pane", "herdr"), "machine:herdr:pane", "generation").adapter, "herdr");
});

test("in-flight terminal reads reject stale binding results, invalidation and adapter failures", async () => {
  let target = session();
  let release = deferred<string>();
  const reader = new TerminalReader((id, generation) => ({
    session: validateTerminalSession(target, id, generation),
    adapter: {
      name: "tmux", async discover() { return []; },
      read: () => release.promise, async send() {}, async interrupt() {},
    },
  }));
  try {
    const stale = reader.read(target.id, target.generation);
    await sleep(0);
    target = { ...target, generation: "new" };
    release.resolve("old content");
    await assert.rejects(stale, /generation changed/);
    release = deferred<string>();
    const invalidated = reader.read(target.id, target.generation);
    await sleep(0);
    reader.invalidate(target.id);
    await assert.rejects(invalidated, /disconnected or changed/);
    release.resolve("late content");
    await sleep(0);
    release = deferred<string>();
    const afterClose = reader.read(target.id, target.generation);
    await sleep(0);
    reader.close();
    await assert.rejects(afterClose, /disconnected or changed/);
    release.resolve("do not retain");
  } finally { reader.close(); }
  const failing = new TerminalReader(() => ({
    session: target,
    adapter: {
      name: "tmux", async discover() { return []; },
      async read() { throw new Error("private terminal output must not be reflected"); },
      async send() {}, async interrupt() {},
    },
  }));
  try {
    await assert.rejects(failing.read(target.id, target.generation), (error: unknown) =>
      error instanceof HttpError && error.status === 502 && !error.message.includes("private"));
  } finally { failing.close(); }
  const staleAdapter = new TerminalReader(() => ({
    session: target,
    adapter: {
      name: "tmux", async discover() { return []; },
      async read() { throw new Error("Stale tmux foreground process"); },
      async send() {}, async interrupt() {},
    },
  }));
  try {
    await assert.rejects(staleAdapter.read(target.id, target.generation),
      (error: unknown) => error instanceof HttpError && error.status === 409);
  } finally { staleAdapter.close(); }
});

test("cache hits revalidate after lookup and the LRU retains at most 32 entries", async () => {
  let reads = 0;
  let validations = 0;
  let changing = false;
  const reader = new TerminalReader((id) => {
    validations++;
    const target = session(id.split(":").at(-1));
    if (changing && validations % 2 === 0) target.connected = false;
    return { session: target, adapter: {
      name: "tmux", async discover() { return []; },
      async read() { reads++; return "x".repeat(65536); },
      async send() {}, async interrupt() {},
    } };
  });
  try {
    for (let index = 0; index < 33; index++) await reader.read(session(String(index)).id, "generation");
    assert.equal(reads, 33);
    await reader.read(session("32").id, "generation");
    assert.equal(reads, 33);
    await reader.read(session("0").id, "generation");
    assert.equal(reads, 34);
    validations = 0;
    changing = true;
    await assert.rejects(reader.read(session("0").id, "generation"), /binding changed/);
  } finally { reader.close(); }
});

test("terminal reads bound concurrent adapters and callers, and timeout releases pending requests", async () => {
  const release = deferred<string>();
  let reads = 0;
  const reader = new TerminalReader((id) => ({
    session: session(id.split(":").at(-1)),
    adapter: {
      name: "tmux", async discover() { return []; },
      async read() { reads++; return release.promise; },
      async send() {}, async interrupt() {},
    },
  }), { timeoutMs: 25 });
  try {
    const pending = Array.from({ length: 8 }, (_, index) => reader.read(session(String(index)).id, "generation"));
    const outcomes = Promise.allSettled(pending);
    await assert.rejects(reader.read(session("overflow").id, "generation"), /concurrent terminal reads/);
    const duplicates = Array.from({ length: 120 }, () => reader.read(session("0").id, "generation"));
    const duplicateOutcomes = Promise.allSettled(duplicates);
    await assert.rejects(reader.read(session("0").id, "generation"), /Too many terminal read requests/);
    for (const result of await outcomes) {
      assert.equal(result.status, "rejected");
      if (result.status === "rejected") assert.equal((result.reason as HttpError).status, 504);
    }
    await duplicateOutcomes;
    assert.equal(reads, 8);
    release.resolve("late");
    await sleep(0);
    assert.equal((await reader.read(session("new").id, "generation")).content, "late");
  } finally { reader.close(); }
});

test("wire terminal result schemas are bounded and failures cannot look like empty successful reads", () => {
  const base = { type: "terminal-read-result", requestId: randomUUID(), sessionId: "s", generation: "g" };
  assert.equal(wireSchema.parse({ ...base, status: "error", httpStatus: 409, error: "Offline" }).type, base.type);
  assert.equal(terminalReadResultSchema.safeParse({ ...base, status: "ok", content: "" }).success, false);
  assert.equal(terminalReadResultSchema.safeParse({
    ...base, status: "ok", content: "x".repeat(65537), capturedAt: new Date().toISOString(), truncated: false,
  }).success, false);
  assert.equal(plainTerminalText("\x1b]0;title\x07\x1b[31mred\x1b[0m\nnext\r\x07"), "red\nnext");
});
