import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { forkNativeSession } from "../../dist/sessions/session-fork.js";

async function fixture(t: TestContext, behavior = "success", protocolVersion: unknown = 3) {
  const home = await mkdtemp(join(tmpdir(), "abr-native-fork-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = randomUUID(), fork = randomUUID(), executable = join(home, "runtime");
  await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync("pid", String(process.pid));
fs.writeFileSync("args", JSON.stringify(process.argv.slice(2)));
let buffer = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  const end = buffer.indexOf("\\r\\n\\r\\n");
  if (end < 0) return;
  const size = Number(/Content-Length: (\\d+)/.exec(buffer.subarray(0,end).toString())[1]);
  if (buffer.length < end + 4 + size) return;
  const request = JSON.parse(buffer.subarray(end+4,end+4+size));
  buffer = buffer.subarray(end+4+size);
  fs.appendFileSync("requests", JSON.stringify(request)+"\\n");
  if (${JSON.stringify(behavior)} === "timeout") return;
  if (${JSON.stringify(behavior)} === "oversized") { process.stdout.write("x".repeat(9000)); return; }
  const reply = {jsonrpc:"2.0", id:request.id, result:request.method === "ping" ? {protocolVersion:${JSON.stringify(protocolVersion)}} : {sessionId:${JSON.stringify(fork)}}};
  if (request.method === "sessions.fork") {
    if (${JSON.stringify(behavior)} === "same-source") reply.result.sessionId = request.params.sessionId;
    if (${JSON.stringify(behavior)} === "error") { delete reply.result; reply.error = {code:-32601,message:"PRIVATE_CONFIG"}; }
  }
  const body = JSON.stringify(reply), frame = "Content-Length: "+Buffer.byteLength(body)+"\\r\\n\\r\\n"+body;
  process.stdout.write(frame.slice(0,8));
  setTimeout(()=>process.stdout.write(frame.slice(8)),5);
});
`, { mode: 0o700 });
  return { home, source, fork, executable };
}

for (const protocolVersion of [3, 4]) test(`native fork supports protocol ${protocolVersion} with one fork request and stops its helper`, async t => {
  const f = await fixture(t, "success", protocolVersion);
  assert.equal(await forkNativeSession(f.executable, f.source, f.home, { ...process.env, COPILOT_HOME: f.home }), f.fork);
  const requests = (await readFile(join(f.home, "requests"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(requests.map(request => request.method), ["ping", "sessions.fork"]);
  assert.deepEqual(requests[1].params, { sessionId: f.source });
  assert.deepEqual(JSON.parse(await readFile(join(f.home, "args"), "utf8")), ["--headless", "--stdio", "--no-auto-update", "--no-auto-login"]);
  const pid = Number(await readFile(join(f.home, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

for (const version of [2, 5, "4", null]) test(`native fork rejects protocol ${JSON.stringify(version)} before requesting a fork`, async t => {
  const f = await fixture(t, "success", version);
  await assert.rejects(forkNativeSession(f.executable, f.source, f.home, process.env),
    /No fork was requested/);
  const requests = (await readFile(join(f.home, "requests"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(requests.map(request => request.method), ["ping"]);
});

for (const behavior of ["same-source", "error", "oversized", "timeout"]) test(`native fork fails explicitly for ${behavior} without retrying`, async t => {
  const f = await fixture(t, behavior);
  await assert.rejects(forkNativeSession(f.executable, f.source, f.home, process.env, behavior === "timeout" ? 300 : 5000),
    error => error instanceof Error && !error.message.includes("PRIVATE_CONFIG"));
  const requests = (await readFile(join(f.home, "requests"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.ok(requests.filter(request => request.method === "sessions.fork").length <= 1);
  const pid = Number(await readFile(join(f.home, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("installed Copilot forks an isolated saved conversation without changing its source", { skip: !process.env.ABR_NATIVE_FORK_CLI }, async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-real-native-fork-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = randomUUID(), directory = join(home, "session-state", source);
  await mkdir(directory, { recursive: true });
  const timestamp = new Date().toISOString();
  const start = { id: randomUUID(), parentId: null, timestamp, type: "session.start",
    data: { sessionId: source, version: 1, producer: "copilot", copilotVersion: "1.0.108", context: { cwd: home } } };
  const user = { id: randomUUID(), parentId: start.id, timestamp, type: "user.message", data: { content: "Synthetic fork question" } };
  const assistant = { id: randomUUID(), parentId: user.id, timestamp, type: "assistant.message",
    data: { content: "Synthetic fork answer", messageId: randomUUID(), phase: "final_answer" } };
  const content = [start, user, assistant].map(event => JSON.stringify(event)).join("\n") + "\n";
  await writeFile(join(directory, "events.jsonl"), content);
  const fork = await forkNativeSession(process.env.ABR_NATIVE_FORK_CLI!, source, home, { ...process.env, COPILOT_HOME: home });
  assert.notEqual(fork, source);
  assert.equal(await readFile(join(directory, "events.jsonl"), "utf8"), content);
  const history = await readFile(join(home, "session-state", fork, "events.jsonl"), "utf8");
  assert.match(history, /Synthetic fork question/);
  assert.match(history, /Synthetic fork answer/);
});
