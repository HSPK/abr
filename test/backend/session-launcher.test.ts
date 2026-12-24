import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, link, mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SessionLauncher } from "../../dist/sessions/session-launcher.js";
import { MachineWorkspace } from "../../dist/workspace/machine-workspace.js";
import { sessionManagerName } from "../../dist/sessions/session-launch-profiles.js";
import { SessionLaunchSettingsFile } from "../../dist/sessions/session-launch-settings.js";
import { workspaceQuerySchema, workspaceReplySchema, type WorkspaceReply, type SessionLauncherKind, type TmuxTarget, type HerdrTarget } from "../../dist/protocol/machine-workspace-protocol.js";
const exec = promisify(execFile);

async function assertLaunchInfo(workspace: MachineWorkspace, reply: Extract<WorkspaceReply, { operation: "session-open" | "session-fork" | "session-resume" }>) {
  const launch = { launcher: reply.launcher, attach: reply.attach };
  assert.deepEqual(await workspace.run({ operation: "session-launch-info", nativeSessionId: reply.nativeSessionId }),
    { operation: "session-launch-info", nativeSessionId: reply.nativeSessionId, launch });
}

test("launch info reads only the committed exact-native receipt and rejects unavailable or unsafe records", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-launch-info-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const launcher = new SessionLauncher(home), nativeSessionId = randomUUID(), id = randomUUID();
  assert.deepEqual(await launcher.launchInfo(nativeSessionId), { operation: "session-launch-info", nativeSessionId, launch: null });
  const directory = join(home, "session-launches"), receipt = join(directory, `${id}.json`), target = join(directory, `${nativeSessionId}.launch`);
  await mkdir(directory, { mode: 0o700 });
  const launch = { id, cwd: "/fixture", nativeSessionId, launcher: "tmux" as const, attach: "tmux -L fixture attach-session" };
  await writeFile(receipt, JSON.stringify({ fingerprint: "claimed", reply: { operation: "session-fork", ...launch } }), { mode: 0o600 });
  await writeFile(join(directory, `${randomUUID()}.json`), "unrelated corrupt receipt", { mode: 0o600 });
  await link(receipt, target);
  const expected = { operation: "session-launch-info", nativeSessionId, launch: { launcher: launch.launcher, attach: launch.attach } };
  assert.deepEqual(await launcher.launchInfo(nativeSessionId), expected);
  assert.deepEqual(await new SessionLauncher(home).launchInfo(nativeSessionId), expected);
  assert.equal(workspaceReplySchema.safeParse({ ...expected, launch: { ...expected.launch, nativeSessionId: randomUUID() } }).success, false);
  await chmod(target, 0o644);
  await assert.rejects(launcher.launchInfo(nativeSessionId), /Invalid launch receipt/);
  await chmod(target, 0o600);
  await writeFile(target, JSON.stringify({ reply: { operation: "session-fork", ...launch, nativeSessionId: randomUUID() } }));
  await assert.rejects(launcher.launchInfo(nativeSessionId), /Invalid session launch receipt/);
  await writeFile(target, JSON.stringify({ fingerprint: "pending" }));
  await assert.rejects(launcher.launchInfo(nativeSessionId), /Invalid session launch receipt/);
  await writeFile(target, "{broken");
  await assert.rejects(launcher.launchInfo(nativeSessionId), /Invalid launch receipt/);
  await writeFile(target, "x".repeat(16385));
  await assert.rejects(launcher.launchInfo(nativeSessionId), /Invalid launch receipt/);
  await unlink(target); await symlink(receipt, target);
  await assert.rejects(launcher.launchInfo(nativeSessionId), { code: "ELOOP" });
  await assert.rejects(launcher.launchInfo("../outside"));
});

interface Started { pid: number; args: string[]; cwd: string; home: string; nativeHome: string; tty: boolean; instructions: string }
async function fixture(t: TestContext, mode: SessionLauncherKind = "tmux") {
  // Herdr appends the session name to its XDG socket path, which must fit sockaddr_un.
  const base = mode === "herdr" && process.platform !== "win32" ? "/tmp" : tmpdir();
  const root = await mkdtemp(join(base, `abr-${mode}-background-`));
  const cwd = join(root, "project ' with $literal %name"), home = join(root, "abr"), nativeHome = join(root, "copilot");
  await mkdir(cwd);
  const executable = join(root, "fake-copilot");
  await writeFile(executable, `#!${process.execPath}
const fs=require('node:fs'),id=process.argv[2].split('=')[1];
fs.appendFileSync('starts-'+id, 'started\\n');
fs.writeFileSync('launched-'+id+'.json',JSON.stringify({pid:process.pid,args:process.argv.slice(2),cwd:process.cwd(),home:process.env.ABR_HOME,nativeHome:process.env.COPILOT_HOME,tty:!!process.stdin.isTTY,instructions:process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS}));
setInterval(()=>{},1000);
`, { mode: 0o700 });
  const environment = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"), COPILOT_CUSTOM_INSTRUCTIONS_DIRS: join(root, "existing"),
    XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache") };
  const options = { executable, copilotHome: nativeHome, extensionInstalled: async () => true, serviceScope: true, environment };
  const launcher = new SessionLauncher(home, options);
  const workspaces: MachineWorkspace[] = [];
  const ids: string[] = [], sockets = new Set<string>(), herdrSessions = new Set<string>();
  const started = async (id: string): Promise<Started> => {
    for (let count = 0; count < 150; count++) {
      try { return JSON.parse(await readFile(join(cwd, `launched-${id}.json`), "utf8")) as Started; }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      await delay(50);
    }
    throw new Error(`${mode} did not start Copilot in the background`);
  };
  t.after(async () => {
    for (const workspace of workspaces) workspace.close();
    for (const session of herdrSessions) await exec("herdr", ["--session", session, "server", "stop"], { env: environment, timeout: 5000 }).catch(() => {});
    for (const id of ids) {
      try {
        const data = JSON.parse(await readFile(join(cwd, `launched-${id}.json`), "utf8")) as Started;
        try { process.kill(data.pid, "SIGTERM"); } catch {}
      } catch {}
      if (mode === "herdr") await exec("herdr", ["--session", sessionManagerName(id), "server", "stop"], { env: environment, timeout: 5000 }).catch(() => {});
      for (const suffix of ["scope", "service"]) await exec("systemctl", ["--user", "stop", `abr-${id}.${suffix}`], { timeout: 5000 }).catch(() => {});
    }
    for (const socket of sockets) await exec("tmux", ["-L", socket, "kill-server"], { env: environment, timeout: 3000 }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const available = (await launcher.capabilities()).launchers.find(item => item.id === mode)?.available;
  if (!available) { t.skip(`${mode} with independent systemd user units is unavailable`); return; }
  const workspace = await MachineWorkspace.create(root, launcher); workspaces.push(workspace);
  const launch = async (target?: TmuxTarget, herdr?: HerdrTarget) => {
    const id = randomUUID(); ids.push(id);
    sockets.add(target?.mode === "shared" ? target.socket : sessionManagerName(id));
    if (herdr) { assert.ok(herdr.session.startsWith("abr-test-")); herdrSessions.add(herdr.session); }
    const query = { operation: "session-open" as const, id, launcher: mode, cwd, ...(target ? { tmux: target } : {}), ...(herdr ? { herdr } : {}) };
    const reply = await workspace.run(query);
    assert.equal(reply.operation, "session-open");
    if (reply.operation !== "session-open") throw new Error("Wrong reply");
    return { query, reply, child: await started(id) };
  };
  return { root, cwd, home, nativeHome, executable, options, launcher, workspace, workspaces, ids, sockets, launch, started, environment };
}

test("agent launches recheck exact settings and replay the real Codex ID without starting twice", async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-native-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const thread = randomUUID(), revision = "a".repeat(64);
  let starts = 0;
  const launcher = new SessionLauncher(home, {
    adapter: () => ({
      canLaunch: () => true,
      async openThread(cwd, model, custom) {
        assert.deepEqual([cwd, model, custom], [home, "test-model", true]);
        starts++;
        return thread;
      },
      close() {}, async dispatch() { throw Error(); }, async read() { throw Error(); }, async interactions() { throw Error(); },
    }),
  });
  let ready = false;
  launcher.preferences.check = async agent => ({ operation: "agent-settings", agent, revision, launchReady: ready,
    protocol: "responses", model: "test-model", hasKey: true, access: "api", baseUrl: "https://example.invalid/v1" });
  const workspace = await MachineWorkspace.create(home, launcher);
  t.after(() => workspace.close());
  const native = { agent: "codex", revision } as const;
  const query = { operation: "session-open", id: randomUUID(), cwd: home, native, launcher: "tmux" } as const;
  await assert.rejects(workspace.run(query), /settings changed/);
  ready = true;
  await assert.rejects(workspace.run({ ...query, native: { ...native, revision: "b".repeat(64) } }), /settings changed/);
  assert.equal(starts, 0);
  const result = await workspace.run(query);
  assert.equal(result.operation, "session-open");
  if (result.operation !== "session-open") throw Error();
  assert.equal(result.nativeSessionId, thread);
  assert.equal(result.launcher, "app-server");
  assert.equal(result.agent, "codex");
  assert.deepEqual(await workspace.run(query), result);
  await assert.rejects(workspace.run({ ...query, native: undefined }), /another request/);
  assert.equal(starts, 1);
});

test("Claude launches in the manager with its own default and no Copilot flags", async t => {
  const f = await fixture(t); if (!f) return;
  const id = randomUUID(), revision = "c".repeat(64);
  f.ids.push(id); f.sockets.add(sessionManagerName(id));
  const executable = join(f.root, "fake-claude");
  await writeFile(executable, `#!${process.execPath}
require("node:fs").writeFileSync("launched-"+process.argv[3]+".json", JSON.stringify({pid:process.pid,args:process.argv.slice(2)}));
setInterval(()=>{},1000);`, { mode: 0o700 });
  const launcher = new SessionLauncher(f.home, { ...f.options, executables: { claude: executable } });
  launcher.checkAgent = async agent => ({ operation: "agent-settings", agent, revision, launchReady: true,
    protocol: "anthropic", model: "sonnet", hasKey: false, access: "account", baseUrl: "" });
  const workspace = await MachineWorkspace.create(f.root, launcher);
  f.workspaces.push(workspace);
  const result = await workspace.run({ operation: "session-open", id, launcher: "tmux", cwd: f.cwd, native: { agent: "claude", revision } });
  assert.ok(result.operation === "session-open" && result.agent === "claude" && result.nativeSessionId === id);
  assert.deepEqual((await f.started(id)).args, ["--session-id", id, "--model", "sonnet"]);
});

test("shared Herdr starts an isolated test server then adds tabs without touching its configuration", async t => {
  const f = await fixture(t, "herdr"); if (!f) return;
  const session = `abr-test-${randomUUID().slice(0, 8)}`;
  const first = await f.launch(undefined, { session, sessionMode: "new", space: { mode: "new", name: "Test space" }, tab: "First tab" });
  assert.deepEqual(first.child.args, [`--session-id=${first.query.id}`, "--yolo"]);
  const record = JSON.parse(await readFile(join(f.home, "session-launches", `${first.query.id}.json`), "utf8"));
  const { workspaceId, paneId } = record.herdrLocation;
  const tabsBefore = JSON.parse((await exec("herdr", ["--session", session, "tab", "list", "--workspace", workspaceId], { env: f.environment })).stdout);
  assert.ok(tabsBefore.result.tabs.some((tab: { label: string }) => tab.label === "First tab"), JSON.stringify(tabsBefore.result.tabs));
  const second = await f.launch(undefined, { session, sessionMode: "existing", space: { mode: "existing", id: workspaceId }, tab: "Second tab" });
  assert.deepEqual(second.child.args, [`--session-id=${second.query.id}`, "--yolo"]);
  assert.equal(second.child.home, f.home); assert.equal(second.child.nativeHome, f.nativeHome);
  const tabs = JSON.parse((await exec("herdr", ["--session", session, "tab", "list", "--workspace", workspaceId], { env: f.environment })).stdout);
  assert.deepEqual(tabs.result.tabs.map((tab: { label: string }) => tab.label), ["First tab", "Second tab"]);
  const firstPane = JSON.parse((await exec("herdr", ["--session", session, "pane", "get", paneId], { env: f.environment })).stdout);
  assert.equal(firstPane.result.pane.pane_id, paneId);
  assert.doesNotThrow(() => process.kill(first.child.pid, 0));
  assert.equal((await readdir(join(f.home, "session-launches"))).some(name => name.endsWith(".toml")), false);
});

test("a launch metadata commit failure keeps its completed receipt and never launches again on replay", async t => {
  const f = await fixture(t); if (!f) return;
  const id = randomUUID();
  f.ids.push(id); f.sockets.add(sessionManagerName(id));
  await mkdir(join(f.home, "session-launches", `${id}.launch`), { recursive: true, mode: 0o700 });
  const query = { operation: "session-open" as const, id, launcher: "tmux" as const, cwd: f.cwd };
  await assert.rejects(f.workspace.run(query), /Machine operation failed/);
  await f.started(id);
  const record = JSON.parse(await readFile(join(f.home, "session-launches", `${id}.json`), "utf8"));
  assert.equal(record.reply.nativeSessionId, id);
  assert.deepEqual(await f.workspace.run(query), record.reply);
  assert.equal(await readFile(join(f.cwd, `starts-${id}`), "utf8"), "started\n");
  await assert.rejects(f.launcher.launchInfo(id), /Invalid launch receipt/);
  assert.equal((await readdir(join(f.home, "session-launches"))).some(name => name.endsWith(".tmp") || name.endsWith(".tmp.launch")), false);
});

for (const mode of ["tmux", "herdr"] as const) test(`${mode} starts without a client PTY and survives workspace replacement`, async t => {
  const f = await fixture(t, mode); if (!f) return;
  const settings = { ...await f.launcher.settings.read(), defaultModel: "fixture-model", defaultReasoningEffort: "high" as const, defaultContextTier: "long_context" as const };
  await f.launcher.settings.write(settings);
  const { query, reply, child } = await f.launch();
  assert.equal(reply.launcher, mode);
  assert.match(reply.attach, new RegExp(mode));
  const namespace = sessionManagerName(query.id);
  const label = async () => {
    if (mode === "tmux") return (await exec("tmux", ["-L", namespace, "display-message", "-p", "#{window_name}"])).stdout.trim();
    const record = JSON.parse(await readFile(join(f.home, "session-launches", `${query.id}.json`), "utf8"));
    const result = await exec("herdr", ["--session", namespace, "tab", "get", record.herdrLocation.tabId], { env: f.environment });
    return JSON.parse(result.stdout).result.tab.label;
  };
  assert.equal(await label(), `New session · ${query.id.slice(0, 8)}`);
  await f.launcher.syncTitle(query.id, "Copilot: project");
  assert.equal(await label(), `New session · ${query.id.slice(0, 8)}`);
  let title = "Initial";
  const launcher = new SessionLauncher(f.home, { ...f.options, currentTitle: () => title });
  const initial = launcher.syncTitle(query.id, title);
  title = "修复\n问题";
  await Promise.all([initial, launcher.syncTitle(query.id, title)]);
  assert.equal(await label(), "修复 问题");
  await f.launcher.syncTitle(query.id, "Later title");
  assert.equal(await label(), "修复 问题");
  if (mode === "tmux") assert.ok(reply.attach.includes(`project-with-literal-name-${query.id.slice(0, 8)}:@`));
  assert.deepEqual(child.args, [`--session-id=${query.id}`, "--model=fixture-model", "--reasoning-effort=high", "--context=long_context", "--yolo"]);
  assert.equal(child.cwd, f.cwd); assert.equal(child.home, f.home); assert.equal(child.nativeHome, f.nativeHome);
  const [existing, context] = child.instructions.split(",");
  assert.equal(existing, join(f.root, "existing"));
  assert.match(await readFile(join(context!, "AGENTS.md"), "utf8"), /erga project info --json/);
  assert.equal(child.tty, true);
  const info = await f.workspace.run({ operation: "info" });
  assert.ok(info.operation === "info" && info.terminals.length === 0);
  await f.launcher.settings.write({ ...settings, revision: 1, defaultModel: null });
  assert.deepEqual(await f.workspace.run(query), reply);
  await assert.rejects(f.workspace.run({ ...query, cwd: f.root }), /another request/);
  const cgroup = await readFile(`/proc/${child.pid}/cgroup`, "utf8");
  assert.match(cgroup, /\.(scope|service)/);
  assert.doesNotMatch(cgroup, /abr-daemon\.service/);
  assert.notEqual(cgroup, await readFile("/proc/self/cgroup", "utf8"));
  f.workspace.close(); await delay(150);
  assert.doesNotThrow(() => process.kill(child.pid, 0));
  const replacement = await MachineWorkspace.create(f.root, new SessionLauncher(f.home, f.options)); f.workspaces.push(replacement);
  assert.deepEqual(await replacement.run(query), reply);
  await assertLaunchInfo(replacement, reply);
  assert.equal((await stat(join(f.home, "session-launches", `${query.id}.json`))).ino,
    (await stat(join(f.home, "session-launches", `${reply.nativeSessionId}.launch`))).ino);
  assert.equal(await readFile(join(f.cwd, `starts-${query.id}`), "utf8"), "started\n");
  await assert.rejects(exec(join(f.home, "session-launches", `${query.id}.sh`), [], { cwd: f.cwd, timeout: 3000 }), /cannot be repeated/);
});

test("a missing shared tmux target is created once and later launches add windows without switching", async t => {
  const f = await fixture(t); if (!f) return;
  const target: TmuxTarget = { mode: "shared", socket: `abr-test-${randomUUID().slice(0, 8)}`, session: "work" };
  const first = await f.launch(target);
  const current = async () => (await exec("tmux", ["-L", target.socket, "display-message", "-p", "-t", "=work", "#{window_id}"])).stdout.trim();
  const before = await current();
  const [second, third] = await Promise.all([f.launch(target), f.launch(target)]);
  assert.equal(await current(), before);
  const windows = (await exec("tmux", ["-L", target.socket, "list-windows", "-t", "=work", "-F", "#{window_name}"])).stdout.trim().split("\n");
  assert.deepEqual(new Set(windows), new Set([first, second, third].map(item => `New session · ${item.query.id.slice(0, 8)}`)));
  await exec("tmux", ["-L", target.socket, "rename-window", "-t", before, "Custom"]);
  await f.launcher.syncTitle(first.query.id, "Ignored");
  await f.launcher.syncTitle(second.query.id, "Second");
  const updated = (await exec("tmux", ["-L", target.socket, "list-windows", "-t", "=work", "-F", "#{window_name}"])).stdout.trim().split("\n");
  assert.deepEqual(new Set(updated), new Set(["Custom", "Second", `New session · ${third.query.id.slice(0, 8)}`]));
  assert.equal(await current(), before);
  for (const item of [first, second, third]) {
    assert.ok(item.reply.attach.includes("work:"));
    assert.deepEqual(item.child.args, [`--session-id=${item.query.id}`, "--yolo"]);
  }
});

test("launch settings persist per machine and reject stale edits", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-launch-settings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = new SessionLaunchSettingsFile(home);
  const defaults = { defaultModel: null, defaultReasoningEffort: null, defaultContextTier: null };
  assert.deepEqual(await file.read(), { ...defaults, revision: 0, tmux: { mode: "isolated" }, defaultLauncher: "tmux" });
  await writeFile(join(home, "session-launch-settings.json"),
    JSON.stringify({ revision: 0, tmux: { mode: "isolated" } }), { mode: 0o600 });
  assert.equal((await file.read()).defaultLauncher, "tmux");
  const settings = { revision: 0, tmux: { mode: "shared" as const, socket: "default", session: "work" } };
  const results = await Promise.allSettled([file.write(settings), file.write(settings)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.deepEqual(await new SessionLaunchSettingsFile(home).read(), { ...defaults, ...settings, revision: 1, defaultLauncher: "tmux" });
  assert.equal((await stat(join(home, "session-launch-settings.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(home), ["session-launch-settings.json"]);
  await file.write({ revision: 1, tmux: settings.tmux, defaultLauncher: "herdr", defaultModel: "fixture-model",
    defaultReasoningEffort: "high", defaultContextTier: "default" });
  const saved = await new SessionLaunchSettingsFile(home).read();
  assert.equal(saved.defaultModel, "fixture-model");
  assert.equal(saved.defaultReasoningEffort, "high");
  assert.equal(saved.defaultContextTier, "default");
  await file.write({ revision: 2, tmux: { mode: "isolated" } });
  assert.equal((await file.read()).defaultLauncher, "herdr");
  assert.deepEqual(await file.read(), { ...saved, revision: 3, tmux: { mode: "isolated" } });
  await file.write({ revision: 3, tmux: { mode: "isolated" }, defaultLauncher: "tmux", defaultModel: null });
  assert.deepEqual(await file.read(), { ...defaults, revision: 4, tmux: { mode: "isolated" }, defaultLauncher: "tmux" });
});

test("tmux launch skips other launchers and receipt replay needs no capability probing", async t => {
  const f = await fixture(t); if (!f) return;
  const probe = join(f.root, "herdr-probed"), herdr = join(f.root, "unselected-herdr");
  await writeFile(herdr, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(probe)}, 'probed'); process.exit(1);\n`, { mode: 0o700 });
  let installed = true, checks = 0;
  const launcher = new SessionLauncher(f.home, { ...f.options, executables: { herdr },
    extensionInstalled: async () => { checks++; return installed; } });
  const id = randomUUID();
  f.ids.push(id); f.sockets.add(sessionManagerName(id));
  const reply = await launcher.launch(id, f.cwd);
  await f.started(id);
  await assert.rejects(stat(probe), { code: "ENOENT" });
  assert.equal(checks, 1);
  installed = false;
  assert.deepEqual(await launcher.launch(id, f.cwd), reply);
  assert.equal(checks, 1);
  assert.equal(await readFile(join(f.cwd, `starts-${id}`), "utf8"), "started\n");
});

test("old PTY launch requests are rejected and missing capabilities never fall back to a terminal", async t => {
  const root = await mkdtemp(join(tmpdir(), "abr-launch-unavailable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missing = new SessionLauncher(root, { executable: join(root, "missing"), extensionInstalled: async () => true });
  assert.equal((await missing.capabilities()).available, false);
  assert.deepEqual((await missing.capabilities()).launchers.map(item => item.id), ["tmux", "herdr"]);
  const noExtension = new SessionLauncher(root, { executable: process.execPath, extensionInstalled: async () => false });
  await assert.rejects(noExtension.launch(randomUUID(), root), /extension/);
  assert.equal(workspaceQuerySchema.safeParse({ operation: "session-open", id: randomUUID(), cwd: root, launcher: "terminal", cols: 80, rows: 24 }).success, false);
  assert.equal(workspaceQuerySchema.parse({ operation: "session-open", id: randomUUID() }).operation, "session-open");
  assert.equal(workspaceQuerySchema.safeParse({ operation: "session-open", id: randomUUID(), tmux: { mode: "shared", socket: "../escape", session: "work" } }).success, false);
});

test("legacy claims cannot be reused by the new launcher and native session directories are preserved", async t => {
  const f = await fixture(t); if (!f) return;
  const id = randomUUID(), directory = join(f.home, "session-launches");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, `${id}.json`), JSON.stringify({ nativeSessionId: id, launcher: "terminal" }), { mode: 0o600 });
  await assert.rejects(f.launcher.launch(id, f.cwd), /already requested/);
  const existing = randomUUID(); await mkdir(join(f.nativeHome, "session-state", existing), { recursive: true });
  await assert.rejects(f.launcher.launch(existing, f.cwd), /already exists/);
  await assert.rejects(f.workspace.run({ operation: "session-open", id: randomUUID(), launcher: "tmux", cwd: tmpdir() }), /outside/);
});

for (const mode of ["tmux", "herdr"] as const) test(`${mode} forks once and starts the returned native ID independently`, async t => {
  const f = await fixture(t, mode); if (!f) return;
  await f.launcher.settings.write({ ...await f.launcher.settings.read(), defaultModel: "fixture-model",
    defaultReasoningEffort: "high", defaultContextTier: "long_context" });
  const source = { sessionId: "machine:extension:source", generation: "original" };
  const sourceId = randomUUID(), forkId = randomUUID(), id = randomUUID();
  let forks = 0;
  const launcher = new SessionLauncher(f.home, { ...f.options,
    resolveForkSource: target => {
      assert.deepEqual(target, source);
      return { nativeSessionId: sourceId, cwd: f.cwd };
    },
    forkNative: async (_executable, nativeId, cwd, env) => {
      forks++;
      assert.equal(nativeId, sourceId); assert.equal(cwd, f.cwd); assert.equal(env.COPILOT_HOME, f.nativeHome);
      await mkdir(join(f.nativeHome, "session-state", forkId), { recursive: true });
      await writeFile(join(f.nativeHome, "session-state", forkId, "events.jsonl"), "{}\n");
      return forkId;
    },
  });
  const workspace = await MachineWorkspace.create(f.root, launcher); f.workspaces.push(workspace);
  f.ids.push(forkId); f.sockets.add(sessionManagerName(forkId));
  const query = { operation: "session-fork" as const, id, source, launcher: mode };
  const reply = await workspace.run(query);
  assert.ok(reply.operation === "session-fork");
  assert.equal(reply.nativeSessionId, forkId);
  assert.equal(reply.id, id);
  await assertLaunchInfo(workspace, reply);
  const child = await f.started(forkId);
  assert.deepEqual(child.args, [`--resume=${forkId}`, "--yolo"]);
  assert.deepEqual(await workspace.run(query), reply);
  assert.equal(forks, 1);
  await assert.rejects(workspace.run({ ...query, source: { ...source, generation: "changed" } }));
  assert.equal(forks, 1);
  const info = await workspace.run({ operation: "info" });
  assert.ok(info.operation === "info" && info.terminals.length === 0);
  const record = JSON.parse(await readFile(join(f.home, "session-launches", `${id}.json`), "utf8"));
  assert.equal(record.nativeSessionId, forkId);
  assert.deepEqual(record.source, source);
  workspace.close();
  assert.doesNotThrow(() => process.kill(child.pid, 0));
});

test("tmux resumes an unregistered saved session without replacing its native ID or history", async t => {
  const f = await fixture(t); if (!f) return;
  await f.launcher.settings.write({ ...await f.launcher.settings.read(), defaultModel: "fixture-model",
    defaultReasoningEffort: "high", defaultContextTier: "long_context" });
  const nativeSessionId = randomUUID(), id = randomUUID(), modifiedAt = "2026-01-02T03:04:05.000Z";
  await mkdir(join(f.nativeHome, "session-state", nativeSessionId), { recursive: true });
  const history = join(f.nativeHome, "session-state", nativeSessionId, "events.jsonl");
  await writeFile(history, "saved conversation\n");
  const launcher = new SessionLauncher(f.home, { ...f.options, readNative: async () => ({
    sessions: [{ nativeSessionId, modifiedAt, cwd: f.cwd, title: "Saved session", inUse: false }], truncated: false,
  }) });
  const workspace = await MachineWorkspace.create(f.root, launcher); f.workspaces.push(workspace);
  f.ids.push(id, nativeSessionId); f.sockets.add(sessionManagerName(id));
  const query = { operation: "session-resume" as const, id, source: { nativeSessionId, modifiedAt }, cwd: f.cwd, launcher: "tmux" as const };
  const reply = await workspace.run(query);
  assert.ok(reply.operation === "session-resume");
  assert.equal(reply.nativeSessionId, nativeSessionId);
  await assertLaunchInfo(workspace, reply);
  const child = await f.started(nativeSessionId);
  assert.deepEqual(child.args, [`--resume=${nativeSessionId}`, "--yolo"]);
  assert.equal(child.nativeHome, f.nativeHome);
  assert.deepEqual(await workspace.run(query), reply);
  assert.equal(await readFile(history, "utf8"), "saved conversation\n");
  assert.equal(await readFile(join(f.cwd, `starts-${nativeSessionId}`), "utf8"), "started\n");
});

test("unknown native fork outcomes stay claimed across retries and daemon replacement", async t => {
  const f = await fixture(t); if (!f) return;
  let forks = 0;
  const nativeSessionId = randomUUID();
  const options = { ...f.options, resolveForkSource: () => ({ nativeSessionId, cwd: f.cwd }),
    forkNative: async () => { forks++; throw new Error("Unconfirmed native fork"); } };
  const source = { sessionId: "source", generation: "original" }, id = randomUUID();
  const launcher = new SessionLauncher(f.home, options);
  await assert.rejects(launcher.launch(id, f.cwd, "tmux", undefined, source), /Unconfirmed/);
  await assert.rejects(new SessionLauncher(f.home, options).launch(id, f.cwd, "tmux", undefined, source), /already requested/);
  assert.equal(forks, 1);
  const missingId = randomUUID(), missingFork = randomUUID();
  const missingHistory = new SessionLauncher(f.home, { ...options, forkNative: async () => missingFork });
  await assert.rejects(missingHistory.launch(missingId, f.cwd, "tmux", undefined, source), /history is missing/);
  await assert.rejects(readFile(join(f.cwd, `launched-${missingFork}.json`)), { code: "ENOENT" });
  await assert.rejects(missingHistory.launch(missingId, f.cwd, "tmux", undefined, source), /already requested/);
});

test("expired fork startup retains its claim and saved history without launching or repeating", async t => {
  const f = await fixture(t); if (!f) return;
  const nativeSessionId = randomUUID(), forkId = randomUUID(), id = randomUUID();
  const source = { sessionId: "source", generation: "original" };
  const directory = join(f.nativeHome, "session-state", forkId);
  let forks = 0;
  const launcher = new SessionLauncher(f.home, { ...f.options,
    resolveForkSource: () => ({ nativeSessionId, cwd: f.cwd }),
    forkNative: async () => {
      forks++;
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "events.jsonl"), "saved fork history\n");
      t.mock.timers.tick(41000);
      return forkId;
    },
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    await assert.rejects(launcher.launch(id, f.cwd, "tmux", undefined, source), /expired or stopped/);
    await assert.rejects(launcher.launch(id, f.cwd, "tmux", undefined, source), /already requested/);
    assert.equal(forks, 1);
    assert.equal(await readFile(join(directory, "events.jsonl"), "utf8"), "saved fork history\n");
    await assert.rejects(stat(join(f.cwd, `launched-${forkId}.json`)), { code: "ENOENT" });
  } finally { t.mock.timers.reset(); }
});
