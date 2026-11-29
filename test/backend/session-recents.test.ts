import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readNativeSessions } from "../../dist/sessions/session-recents.js";

async function fixture(t: TestContext, behavior = "success") {
  const home = await mkdtemp(join(tmpdir(), "abr-native-recents-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const nativeId = randomUUID(), executable = join(home, "runtime");
  const item = { sessionId: nativeId, name: "Saved native session", summary: "Fallback title", isRemote: false,
    modifiedTime: "2026-01-02T03:04:05.000Z", context: { cwd: home } };
  await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync("pid", String(process.pid));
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
  const behavior = ${JSON.stringify(behavior)}, item = ${JSON.stringify(item)};
  if (behavior === "timeout") return;
  if (behavior === "oversized") { process.stdout.write("Content-Length: 3000000\\r\\n\\r\\n"); return; }
  const result = request.method === "ping" ? {protocolVersion:3} :
    request.method === "sessions.list" ? {sessions: behavior === "many" ? Array.from({length:110},(_,i)=>({...item,sessionId:"00000000-0000-4000-8000-"+String(i).padStart(12,"0")})) :
      [item, {...item, sessionId:${JSON.stringify(randomUUID())},isDetached:true}, {...item,isRemote:true}]} :
    request.method === "session.getMetadata" ? {session:item} : {inUse:[item.sessionId]};
  const reply = {jsonrpc:"2.0", id:request.id, result};
  if (behavior === "error" && request.method !== "ping") { delete reply.result; reply.error = {code:-32601,message:"PRIVATE_CONFIG"}; }
  const body = JSON.stringify(reply), frame = "Content-Length: "+Buffer.byteLength(body)+"\\r\\n\\r\\n"+body;
  process.stdout.write(frame.slice(0,8));
  setTimeout(()=>process.stdout.write(frame.slice(8)),5);
});
`, { mode: 0o700 });
  return { home, nativeId, executable, item };
}
test("recent sessions use native metadata without opening sessions and include previously unregistered history", async t => {
  const f = await fixture(t);
  const result = await readNativeSessions(f.executable, f.home, { ...process.env, COPILOT_HOME: f.home });
  assert.deepEqual(result, { sessions: [{ nativeSessionId: f.nativeId, title: f.item.name, cwd: f.home,
    modifiedAt: f.item.modifiedTime, inUse: true }], truncated: false });
  const requests = (await readFile(join(f.home, "requests"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(requests.map(request => request.method), ["ping", "sessions.list", "sessions.checkInUse"]);
  assert.deepEqual(requests[1].params, { source: "local", metadataLimit: 100, includeDetached: false });
  const pid = Number(await readFile(join(f.home, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
test("resume reads the exact saved session and bounds recent metadata", async t => {
  const f = await fixture(t);
  const result = await readNativeSessions(f.executable, f.home, process.env, f.nativeId);
  assert.equal(result.sessions[0]?.nativeSessionId, f.nativeId);
  const requests = (await readFile(join(f.home, "requests"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(requests[1], { jsonrpc: "2.0", id: 2, method: "session.getMetadata", params: { sessionId: f.nativeId } });
  const many = await fixture(t, "many");
  const limited = await readNativeSessions(many.executable, many.home, process.env);
  assert.equal(limited.sessions.length, 100); assert.equal(limited.truncated, true);
});
for (const behavior of ["error", "oversized", "timeout"]) test(`native session metadata handles ${behavior} and stops its helper`, async t => {
  const f = await fixture(t, behavior);
  await assert.rejects(readNativeSessions(f.executable, f.home, process.env, undefined, behavior === "timeout" ? 300 : 5000),
    error => error instanceof Error && !error.message.includes("PRIVATE_CONFIG"));
  const pid = Number(await readFile(join(f.home, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
test("installed Copilot lists and inspects an isolated saved conversation without resuming it", { skip: !process.env.ABR_NATIVE_FORK_CLI }, async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-real-native-recents-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const nativeId = randomUUID(), directory = join(home, "session-state", nativeId);
  await mkdir(directory, { recursive: true });
  const timestamp = new Date().toISOString();
  const start = { id: randomUUID(), parentId: null, timestamp, type: "session.start",
    data: { sessionId: nativeId, version: 1, producer: "copilot", copilotVersion: "1.0.110", context: { cwd: home } } };
  const user = { id: randomUUID(), parentId: start.id, timestamp, type: "user.message", data: { content: "Synthetic recent session" } };
  const content = [start, user].map(event => JSON.stringify(event)).join("\n") + "\n";
  await writeFile(join(directory, "events.jsonl"), content);
  const env = { ...process.env, COPILOT_HOME: home };
  const recent = await readNativeSessions(process.env.ABR_NATIVE_FORK_CLI!, home, env);
  assert.equal(recent.sessions.length, 1);
  assert.equal(recent.sessions[0]?.nativeSessionId, nativeId);
  assert.equal(recent.sessions[0]?.inUse, false);
  const exact = await readNativeSessions(process.env.ABR_NATIVE_FORK_CLI!, home, env, nativeId);
  assert.deepEqual(exact, recent);
  assert.equal(await readFile(join(directory, "events.jsonl"), "utf8"), content);
});
