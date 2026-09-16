import test from "node:test";
import assert from "node:assert/strict";
import { formatEvent, selectSession } from "../connect.js";
import type { Session } from "../protocol.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { AbrClient } from "../client.js";

test("terminal client does not execute event control sequences", () => {
  const text = formatEvent({
    id: "e", sessionId: "s", generation: "g", timestamp: new Date().toISOString(),
    type: "assistant.message", data: { content: "\x1b[31mhello\x1b[0m\x07\nworld" },
  });
  assert.equal(text, "[assistant.message]\nhello\nworld");
});

test("session selection never guesses among ambiguous matches", () => {
  const session = (id: string): Session => ({
    id, nativeSessionId: id, generation: "g", machineId: "m", adapter: "extension",
    title: id, cwd: "/tmp", connected: true, activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  });

  const sessions = [session("machine:extension:abc-1"), session("machine:extension:abc-2")];
  assert.throws(() => selectSession(sessions, "abc"), /Ambiguous/);
  assert.equal(selectSession(sessions, "abc-1").id, sessions[0]!.id);
  assert.throws(() => selectSession(sessions, "nonexistent"), /not found/);
});

test("interactive terminal connect reads transient content instead of stored history and sanitizes output", async (context) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { connect } from ${JSON.stringify(new URL("../connect.js", import.meta.url).href)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    const session = {
      id: "m:tmux:pane", nativeSessionId: "pane", machineId: "m", generation: "g", adapter: "tmux",
      connected: true, capabilities: { read: true, terminal: true, prompt: false, interrupt: false },
    };
    await connect({
      sessions: async () => [session],
      terminal: async (requested) => {
        if (requested.generation !== "g") throw new Error("wrong generation");
        return { sessionId: session.id, generation: "g", content: "\\x1b[31mtransient output\\x1b[0m\\x07", truncated: true };
      },
      history: async () => { throw new Error("stored history must not be read"); },
    }, session.id);
  `], { stdio: ["pipe", "pipe", "pipe"] });
  const timer = setTimeout(() => child.kill(), 10000);
  context.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill(); });
  let output = "";
  let errors = "";
  let quitting = false;
  child.stdout.on("data", (data: Buffer) => {
    output += data.toString();
    if (!quitting && output.includes("transient output")) {
      quitting = true;
      child.stdin.end("/quit\n");
    }
  });

  child.stderr.on("data", (data: Buffer) => { errors += data.toString(); });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, errors);
  assert.match(output, /\[terminal; truncated\]\ntransient output/);
  assert.doesNotMatch(output, /\x1b\[31m|\x07|stored history/);
  assert.doesNotMatch(errors, /stored history/);
});

test("interactive SDK connect carries the native epoch and refuses to mix rewritten history", async (context) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { connect } from ${JSON.stringify(new URL("../connect.js", import.meta.url).href)};
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    const session = {
      id: "m:extension:native", nativeSessionId: "native", machineId: "m", generation: "bridge-g", adapter: "extension",
      connected: true, capabilities: { read: true, terminal: false, prompt: true, interrupt: true },
    };
    let reads = 0;
    await connect({
      sessions: async () => [session],
      history: async (id, cursor, epoch) => {
        reads++;
        if (reads === 2 && (id !== session.id || cursor !== 1 || epoch !== "first-epoch")) throw new Error("Native epoch was not carried");
        return { cursor: reads, historyEpoch: reads === 1 ? "first-epoch" : "changed-epoch", events: [{
          sequence: reads, event: { type: "assistant.message", data: { content: reads === 1 ? "initial native message" : "must not mix this reply" } },
        }] };
      },
    }, session.id);
  `], { stdio: ["pipe", "pipe", "pipe"] });
  const timer = setTimeout(() => child.kill(), 10000);
  context.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill(); });
  let output = "", errors = "";
  child.stdout.on("data", (data: Buffer) => { output += data.toString(); });
  child.stderr.on("data", (data: Buffer) => { errors += data.toString(); });
  const [code] = await once(child, "exit");
  assert.equal(code, 1);
  assert.match(output, /initial native message/);
  assert.doesNotMatch(output, /must not mix this reply/);
  assert.match(errors, /Copilot history changed; reconnect/);
  assert.doesNotMatch(errors, /Native epoch was not carried/);
});

test("client history forwards source epochs and uses a separate timeout from ordinary requests", async (context) => {
  const timeouts: number[] = [];
  const urls: URL[] = [];
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    timeouts.push(milliseconds);
    return new AbortController().signal;
  });
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    urls.push(url);
    return Response.json(url.pathname === "/api/sessions" ? { sessions: [] }
      : { events: [], cursor: 42, historyEpoch: "opaque:epoch/one" });
  });
  const client = new AbrClient("http://127.0.0.1:7789", "fixture-token-not-a-real-credential");
  await client.history("session", 42, "opaque:epoch/one");
  await client.sessions();
  assert.equal(urls[0]?.searchParams.get("historyEpoch"), "opaque:epoch/one");
  assert.equal(urls[0]?.searchParams.get("after"), "42");
  assert.deepEqual(timeouts, [35000, 15000]);
});
