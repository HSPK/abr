import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionLauncher } from "../../dist/sessions/session-launcher.js";
import { MachineWorkspace } from "../../dist/workspace/machine-workspace.js";
import type { RecentSession } from "../../dist/protocol/machine-workspace-protocol.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "abr-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nativeHome = join(root, "copilot"), home = join(root, "abr"), manager = join(root, "tmux");
  const source = { nativeSessionId: randomUUID(), modifiedAt: "2026-01-02T03:04:05.000Z" };
  const record: RecentSession = { ...source, title: "Not previously registered", cwd: root, inUse: false };
  const history = join(nativeHome, "session-state", source.nativeSessionId, "events.jsonl");
  await mkdir(join(nativeHome, "session-state", source.nativeSessionId), { recursive: true });
  await writeFile(history, "original saved history\n");
  await writeFile(manager, `#!${process.execPath}
const fs=require("node:fs"),args=process.argv.slice(2);
if(args.includes("has-session")) { console.error("no server running"); process.exit(1); }
fs.appendFileSync(${JSON.stringify(join(root, "manager-calls"))}, JSON.stringify(args)+"\\n");
console.log("@0");
`, { mode: 0o700 });
  let reads = 0, connected = false;
  const options = { executable: process.execPath, copilotHome: nativeHome, serviceScope: false,
    extensionInstalled: async () => true, executables: { tmux: manager, herdr: join(root, "missing") },
    isSessionConnected: () => connected,
    readNative: async (_executable: string, cwd: string, env: NodeJS.ProcessEnv, nativeId?: string) => {
      reads++;
      assert.equal(cwd, root); assert.equal(env.COPILOT_HOME, nativeHome);
      if (nativeId) assert.equal(nativeId, source.nativeSessionId);
      return { sessions: [{ ...record }], truncated: false };
    } };
  const launcher = new SessionLauncher(home, options), workspace = await MachineWorkspace.create(root, launcher);
  t.after(() => workspace.close());
  const query = { operation: "session-resume" as const, id: randomUUID(), cwd: root, source, launcher: "tmux" as const };
  return { root, home, nativeHome, source, record, history, options, launcher, workspace, query,
    reads: () => reads, connect: () => { connected = true; } };
}
test("saved sessions resume with their original ID, replay receipts, and can resume again after a later close", async t => {
  const f = await fixture(t);
  const recent = await f.workspace.run({ operation: "session-recents" });
  assert.ok(recent.operation === "session-recents");
  assert.equal(recent.sessions[0]?.title, "Not previously registered");
  const reply = await f.workspace.run(f.query);
  assert.ok(reply.operation === "session-resume");
  assert.equal(reply.nativeSessionId, f.source.nativeSessionId);
  assert.notEqual(reply.id, reply.nativeSessionId);
  const wrapper = await readFile(join(f.home, "session-launches", `${f.query.id}.sh`), "utf8");
  assert.ok(wrapper.includes(`--resume=${f.source.nativeSessionId}`));
  assert.ok(!wrapper.includes("--session-id="));
  assert.deepEqual(await new SessionLauncher(f.home, f.options).launch(f.query.id, f.root, "tmux", undefined, undefined, undefined, f.source), reply);
  await assert.rejects(f.workspace.run({ ...f.query, id: randomUUID() }), /already claimed for resume/);
  assert.equal((await readFile(join(f.root, "manager-calls"), "utf8")).trim().split("\n").length, 1);
  assert.equal(await readFile(f.history, "utf8"), "original saved history\n");
  f.record.modifiedAt = "2026-01-03T03:04:05.000Z";
  const next = { ...f.query, id: randomUUID(), source: { ...f.source, modifiedAt: f.record.modifiedAt } };
  await f.workspace.run(next);
  assert.equal((await readFile(join(f.root, "manager-calls"), "utf8")).trim().split("\n").length, 2);
  assert.ok((await readdir(join(f.home, "session-launches"))).includes(`${next.id}.sh`));
  f.connect();
  const running = await f.workspace.run({ operation: "session-recents" });
  assert.ok(running.operation === "session-recents" && running.sessions[0]?.inUse);
});
test("resume rechecks after its durable claim and never repeats an uncertain launch", async t => {
  const f = await fixture(t);
  let checks = 0;
  const options = { ...f.options, readNative: async (...args: Parameters<typeof f.options.readNative>) => {
    const result = await f.options.readNative(...args);
    if (++checks > 1) result.sessions[0]!.inUse = true;
    return result;
  } };
  const launcher = new SessionLauncher(f.home, options);
  await assert.rejects(launcher.launch(f.query.id, f.root, "tmux", undefined, undefined, undefined, f.source), /already running/);
  assert.equal(checks, 2);
  await assert.rejects(new SessionLauncher(f.home, options).launch(f.query.id, f.root, "tmux", undefined, undefined, undefined, f.source), /already requested/);
  assert.equal(checks, 2);
  await assert.rejects(readFile(join(f.root, "manager-calls")), { code: "ENOENT" });
  assert.equal(await readFile(f.history, "utf8"), "original saved history\n");
});
for (const state of ["running", "changed", "connected", "missing-directory"]) test(`resume rejects ${state} saved targets before claiming`, async t => {
  const f = await fixture(t);
  if (state === "running") f.record.inUse = true;
  if (state === "changed") f.record.modifiedAt = "2026-01-03T03:04:05.000Z";
  if (state === "connected") f.connect();
  if (state === "missing-directory") f.record.cwd = undefined;
  await assert.rejects(f.workspace.run(f.query), /running|changed|connected/);
  assert.deepEqual(await readdir(join(f.home, "session-launches")), []);
  await assert.rejects(readFile(join(f.root, "manager-calls")), { code: "ENOENT" });
});
