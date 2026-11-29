import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionLauncher } from "../../dist/sessions/session-launcher.js";
import { herdrTargetSchema, workspaceQuerySchema, type HerdrTarget } from "../../dist/protocol/machine-workspace-protocol.js";

async function fixture(t: TestContext, mode = "") {
  const root = await mkdtemp(join(tmpdir(), "abr-herdr-target-")), home = join(root, "abr"), nativeHome = join(root, "native");
  await mkdir(home, { mode: 0o700 });
  const binary = join(root, "herdr"), log = join(root, "commands.jsonl");
  await writeFile(binary, `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const raw=process.argv.slice(2),args=raw[0]==='--session'?raw.slice(2):raw;
if(args[0]==='--default-config') { console.log('default_shell resume_agents_on_restore');process.exit(); }
fs.appendFileSync(process.env.TEST_LOG,JSON.stringify({args:raw,herdr:Object.keys(process.env).filter(key=>key.startsWith('HERDR_'))})+'\\n');
const mode=process.env.TEST_MODE,reply=value=>console.log(JSON.stringify({result:value}));
if(args.join(' ')==='session list --json') {
 console.log(JSON.stringify({sessions:mode==='session-list-error'?'bad':[
  {name:'default',default:true,running:true,session_dir:'/private/not-for-browser',socket_path:'/private/socket'},
  {name:'work',default:false,running:true},{name:'saved',default:false,running:false}
 ]}));process.exit();
}
if(args[0]==='status') { console.log(JSON.stringify(mode==='status-error'?{error:'failed'}:{running:mode!=='stopped'}));process.exit(mode==='status-error'?1:0); }
if(args.join(' ')==='workspace list') { reply({workspaces:mode==='missing'?[]:[{workspace_id:mode==='alphabetic'?'wA':'w7',label:'Development'}]});process.exit(); }
const workspace=args[0]==='workspace'?'w8':args[args.indexOf('--workspace')+1];
const suffix=mode==='alphabetic'?'B':'9';
const tab={tab_id:workspace+':t'+suffix,workspace_id:workspace},pane={pane_id:workspace+':p'+suffix,tab_id:tab.tab_id,workspace_id:workspace,agent:null};
if(args[1]==='create') {
  if(mode==='create-error') {console.error('unconfirmed creation');process.exit(1);}
  if(mode==='wrong-space') {tab.workspace_id='w99';}
  reply({tab,root_pane:pane});process.exit();
}
if(args[0]==='pane'&&args[1]==='process-info') {
 const id=args[3];reply({process_info:{pane_id:id,shell_pid:100,foreground_process_group_id:100,foreground_processes:[{pid:100,name:'bash'}]}});process.exit();
}
if(args[0]==='pane'&&args[1]==='get') {
 const id=args[2],w=id.split(':')[0];reply({pane:{pane_id:id,tab_id:w+':t'+suffix,workspace_id:w,agent:mode==='occupied'?'copilot':null}});process.exit();
}
if(args[0]==='pane'&&args[1]==='run') process.exit();
reply({type:'ok'});
`, { mode: 0o700 });
  const environment = { ...process.env, HERDR_SESSION: "unrelated", HERDR_CONFIG_PATH: "/unrelated/config",
    HERDR_SOCKET: "/unrelated/socket", HERDR_PANE_ID: "w99:p9", TEST_LOG: log, TEST_MODE: mode };
  const options = { executable: process.execPath, extensionInstalled: async () => true, copilotHome: nativeHome,
    executables: { herdr: binary }, serviceScope: false, environment };
  const launcher = new SessionLauncher(home, options);
  t.after(async () => { launcher.close(); await rm(root, { recursive: true, force: true }); });
  const commands = async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { args: string[]; herdr: string[] });
  return { root, home, binary, launcher, commands, options };
}
test("blank Herdr target uses the default session and creates only an explicitly targeted tab", async t => {
  const f = await fixture(t), id = randomUUID();
  const target: HerdrTarget = { session: "", space: { mode: "existing", id: "w7" }, tab: "Review ' $literal" };
  assert.deepEqual(await f.launcher.herdrWorkspaces(""), { operation: "herdr-workspaces", session: "", running: true,
    spaces: [{ id: "w7", name: "Development" }] });
  const result = await f.launcher.launch(id, f.root, "herdr", undefined, undefined, target);
  assert.equal(result.attach, "'herdr'");
  const commands = await f.commands();
  assert.ok(commands.every(command => command.herdr.length === 0));
  assert.ok(commands.every(command => command.args[0] !== "--session"));
  const create = commands.find(command => command.args[0] === "tab" && command.args[1] === "create")!.args;
  assert.deepEqual(create.slice(0, 6), ["tab", "create", "--workspace", "w7", "--label", target.tab]);
  assert.ok(create.includes("--no-focus")); assert.ok(!create.includes("--focus"));
  assert.ok(create.includes(`ABR_HOME=${f.home}`));
  const run = commands.find(command => command.args[0] === "pane" && command.args[1] === "run")!.args;
  assert.equal(run[2], "w7:p9"); assert.match(run[3]!, /^exec \/bin\/sh '/);
  const receipt = JSON.parse(await readFile(join(f.home, "session-launches", `${id}.json`), "utf8"));
  assert.equal(receipt.herdrLocation.paneId, "w7:p9");
  assert.deepEqual(await f.launcher.launch(id, f.root, "herdr", undefined, undefined, target), result);
  await assert.rejects(f.launcher.launch(id, f.root, "herdr", undefined, undefined, { ...target, tab: "Other" }), /another request/);
  assert.equal((await f.commands()).filter(command => command.args[1] === "run").length, 1);
});
test("named Herdr targets create and name their new space and its first tab", async t => {
  const f = await fixture(t);
  const target: HerdrTarget = { session: "work", space: { mode: "new", name: "Feature space" }, tab: "Copilot feature" };
  const reply = await f.launcher.launch(randomUUID(), f.root, "herdr", undefined, undefined, target);
  assert.equal(reply.attach, "'herdr' '--session' 'work'");
  const commands = (await f.commands()).filter(command => command.args[0] !== "--default-config").map(command => {
    assert.deepEqual(command.args.slice(0, 2), ["--session", "work"]); return command.args.slice(2);
  });
  assert.ok(commands.some(args => args[0] === "workspace" && args[1] === "create" && args.includes("Feature space")));
  assert.ok(commands.some(args => JSON.stringify(args) === JSON.stringify(["tab", "rename", "w8:t9", "Copilot feature"])));
  assert.ok(!commands.some(args => args[0] === "server" || args[0] === "tab" && args[1] === "create"));
});
test("Herdr alphanumeric Space, tab and pane handles are preserved exactly", async t => {
  const f = await fixture(t, "alphabetic");
  assert.equal((await f.launcher.herdrWorkspaces("")).spaces[0]?.id, "wA");
  await f.launcher.launch(randomUUID(), f.root, "herdr", undefined, undefined, {
    session: "", space: { mode: "existing", id: "wA" }, tab: "Base-encoded ID",
  });
  const run = (await f.commands()).find(command => command.args[1] === "run");
  assert.equal(run?.args[2], "wA:pB");
});
for (const mode of ["missing", "status-error", "create-error", "wrong-space", "occupied"]) {
  test(`Herdr ${mode} never sends to another pane or retries a claimed launch`, async t => {
    const f = await fixture(t, mode), id = randomUUID();
    const target: HerdrTarget = { session: "work", space: { mode: "existing", id: "w7" }, tab: "Copilot" };
    await assert.rejects(f.launcher.launch(id, f.root, "herdr", undefined, undefined, target));
    await assert.rejects(new SessionLauncher(f.home, f.options).launch(id, f.root, "herdr", undefined, undefined, target), /already requested/);
    const commands = (await f.commands()).map(command => command.args.slice(2));
    assert.ok(!commands.some(args => args[0] === "pane" && args[1] === "run"));
    assert.ok(!commands.some(args => args[0] === "server"));
  });
}
test("Space inspection never starts a stopped server and existing-space launches cannot recreate it", async t => {
  const f = await fixture(t, "stopped");
  assert.deepEqual(await f.launcher.herdrWorkspaces(""), { operation: "herdr-workspaces", session: "", running: false, spaces: [] });
  await assert.rejects(f.launcher.launch(randomUUID(), f.root, "herdr", undefined, undefined, {
    session: "", space: { mode: "existing", id: "w7" }, tab: "Copilot",
  }), /session is stopped/);
  assert.ok(!(await f.commands()).some(command => command.args[0] === "server"));
});
test("Herdr target validation rejects unsafe session names and mixed launch options before creation", async t => {
  const f = await fixture(t);
  const target: HerdrTarget = { session: "", space: { mode: "new", name: "Copilot" }, tab: "Copilot" };
  assert.equal(herdrTargetSchema.safeParse({ ...target, session: "../other" }).success, false);
  assert.equal(herdrTargetSchema.safeParse({ ...target, tab: "name\ncommand" }).success, false);
  assert.equal(herdrTargetSchema.safeParse({ ...target, space: { mode: "existing", id: "--current" } }).success, false);
  assert.equal(workspaceQuerySchema.parse({ operation: "session-open", id: randomUUID(), launcher: "herdr", herdr: target }).operation, "session-open");
  await assert.rejects(f.launcher.launch(randomUUID(), f.root, "tmux", undefined, undefined, target), /Herdr settings/);
  await assert.rejects(f.launcher.launch(randomUUID(), f.root, "herdr", { mode: "isolated" }, undefined, target), /tmux settings/);
});

test("Herdr session inspection returns names and liveness only without creating any session", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.launcher.herdrSessions(), { operation: "herdr-sessions", sessions: [
    { name: "", running: true }, { name: "work", running: true }, { name: "saved", running: false },
  ] });
  assert.deepEqual((await f.commands()).map(command => command.args), [["session", "list", "--json"]]);
});
test("a new session cannot silently reuse an existing name, including a stopped session", async t => {
  const f = await fixture(t);
  for (const session of ["work", "saved"]) {
    await assert.rejects(f.launcher.launch(randomUUID(), f.root, "herdr", undefined, undefined, {
      session, sessionMode: "new", space: { mode: "new", name: "Space" }, tab: "Copilot",
    }), /already exists/);
  }
  assert.ok(!(await f.commands()).some(command => command.args.includes("create") || command.args.includes("run") || command.args.includes("server")));
  await assert.rejects(f.launcher.launch(randomUUID(), f.root, "herdr", undefined, undefined, {
    session: "appeared-after-list", sessionMode: "new", space: { mode: "new", name: "Space" }, tab: "Copilot",
  }), /already running/);
  assert.ok(!(await f.commands()).some(command => command.args.includes("create") || command.args.includes("run")));
});
test("a disappeared existing session or unreadable catalog never falls back to default or new", async t => {
  const f = await fixture(t);
  await assert.rejects(f.launcher.launch(randomUUID(), f.root, "herdr", undefined, undefined, {
    session: "missing", sessionMode: "existing", space: { mode: "new", name: "Space" }, tab: "Copilot",
  }), /no longer exists/);
  assert.ok(!(await f.commands()).some(command => command.args.includes("server") || command.args.includes("create")));
  const bad = await fixture(t, "session-list-error");
  await assert.rejects(bad.launcher.herdrSessions(), /session list/);
  await assert.rejects(bad.launcher.launch(randomUUID(), bad.root, "herdr", undefined, undefined, {
    session: "work", sessionMode: "existing", space: { mode: "new", name: "Space" }, tab: "Copilot",
  }), /session list/);
  assert.ok(!(await bad.commands()).some(command => command.args.includes("server") || command.args.includes("create")));
});
test("choosing an existing Herdr session preserves that exact session on every command", async t => {
  const f = await fixture(t);
  await f.launcher.launch(randomUUID(), f.root, "herdr", undefined, undefined, {
    session: "work", sessionMode: "existing", space: { mode: "existing", id: "w7" }, tab: "Selected session",
  });
  const commands = await f.commands();
  assert.ok(commands.length > 3);
  assert.ok(commands.every(command => command.args[0] === "--session" && command.args[1] === "work"));
});
