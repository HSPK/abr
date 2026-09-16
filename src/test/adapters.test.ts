import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionKey, sessionSchema } from "../protocol.js";
import { HerdrAdapter, ProcessAdapter, TmuxAdapter } from "../adapters/index.js";
import {
  inspectSocket, limits, runCommand, type CommandOptions, type CommandRunner,
  type SocketInspector,
} from "../adapters/common.js";
import { requestHerdr, type HerdrRequest, type HerdrRequester } from "../adapters/herdr.js";
import { isCopilot, LinuxProcesses, type ProcessIdentity, type ProcessSource } from "../adapters/processes.js";

class Processes implements ProcessSource {
  records = new Map<number, ProcessIdentity>();
  constructor() {
    this.put(10, { tty: 0, foregroundGroup: -1 });
    this.put(20, { ppid: 10, group: 20, session: 20, foregroundGroup: 30 });
    this.put(30, { ppid: 20, group: 30, session: 20, foregroundGroup: 30, copilot: true });
  }
  put(pid: number, values: Partial<ProcessIdentity> = {}) {
    const item = {
      pid, ppid: 1, group: pid, session: pid, tty: 34817, foregroundGroup: pid,
      start: "100", identity: `start-${pid}`, cwd: "/project", copilot: false,
      ...this.records.get(pid), ...values,
    };
    this.records.set(pid, item);
    return item;
  }
  async list() { return [...this.records.values()].map((item) => ({ ...item })); }
  async inspect(pid: number) { const item = this.records.get(pid); return item && { ...item }; }
}

const ownedSocket: SocketInspector = async (path) => ({ path, identity: `inode:${path}` });
interface Call { file: string; args: readonly string[]; options: CommandOptions }

function tmuxFixture(allowInput = false, sockets: string[] = []) {
  const processes = new Processes();
  const calls: Call[] = [];
  let mode = "0";
  let sync = "0";
  let inputOff = "0";
  let afterLoad: (() => void) | undefined;
  let afterPaste: (() => void) | undefined;
  const runner: CommandRunner = async (file, args, options) => {
    calls.push({ file, args, options });
    const socket = args[0] === "-S" ? args[1]! : "/tmp/default";
    let stdout = "";
    if (args.includes("list-panes")) {
      stdout = [socket, "10", "%1", "20", "/dev/pts/1", "copilot", "0", mode, sync, inputOff].join("|abr|") + "\n";
    } else if (args.includes("capture-pane")) stdout = "visible screen\n";
    else if (args.includes("load-buffer")) afterLoad?.();
    else if (args.includes("paste-buffer")) afterPaste?.();
    return { stdout, stderr: "" };
  };
  const adapter = new TmuxAdapter({ machineId: "machine", allowInput, sockets }, {
    runner, processes, inspectSocket: ownedSocket,
  });
  return {
    adapter, processes, calls, runner,
    setMode(value: string) { mode = value; },
    setSync(value: string) { sync = value; },
    setInputOff(value: string) { inputOff = value; },
    onLoad(callback: () => void) { afterLoad = callback; },
    onPaste(callback: () => void) { afterPaste = callback; },
  };
}

function herdrFixture(allowInput = false) {
  const processes = new Processes();
  const calls: Call[] = [];
  const requests: { socket: string; request: HerdrRequest }[] = [];
  let corrupt = false;
  let error = false;
  let reportedPid = 30;
  let screenPane = "w1:p1";
  const runner: CommandRunner = async (file, args, options) => {
    calls.push({ file, args, options });
    return {
      stderr: "", stdout: JSON.stringify({ sessions: ["default", "named"].map((name) => ({
        name, default: name === "default", running: true,
        socket_path: `/tmp/herdr-${name}.sock`, session_dir: `/tmp/herdr-${name}`,
      })) }),
    };
  };
  const request: HerdrRequester = async (socket, request) => {
    requests.push({ socket, request });
    if (corrupt) return '{"snapshot":{}}';
    if (error) return JSON.stringify({ id: request.id, error: { code: "pane_not_found", message: "No pane" } });
    let result: unknown;
    switch (request.method) {
      case "session.snapshot":
        result = { type: "session_snapshot", snapshot: {
          version: "0.8.0", protocol: 19, panes: [{ pane_id: "w1:p1", agent_status: "done" }],
        } };
        break;
      case "pane.process_info":
        result = { type: "pane_process_info", process_info: {
          pane_id: request.params.pane_id, shell_pid: 20, tty: null, foreground_process_group_id: 30,
          foreground_processes: [{ pid: reportedPid, name: "copilot", cmdline: "private command line" }],
        } };
        break;
      case "pane.read":
        result = { type: "pane_read", read: {
          pane_id: screenPane, source: "visible", format: "text", text: "Herdr visible screen\n",
        } };
        break;
      case "pane.send_input": result = { type: "ok" }; break;
      default: throw new Error(`Unexpected request: ${request.method}`);
    }
    return JSON.stringify({ id: request.id, result });
  };
  const adapter = new HerdrAdapter({ machineId: "machine", allowInput }, {
    runner, processes, inspectSocket: ownedSocket, request,
  });
  return {
    adapter, processes, calls, requests, runner, request,
    corrupt() { corrupt = true; },
    fail() { error = true; },
    report(pid: number) { reportedPid = pid; },
    readPane(pane: string) { screenPane = pane; },
  };
}

test("process discovery includes standalone bash Copilot but not shells, MCP or nested workers", async () => {
  const processes = new Processes();
  processes.put(40, { ppid: 30, copilot: true });
  const adapter = new ProcessAdapter({ machineId: "local", allowInput: true }, { processes });
  const [session] = await adapter.discover();
  assert.ok(session);
  assert.equal((await adapter.discover()).length, 1);
  assert.equal(session.pid, 30);
  assert.equal(session.generation, (await adapter.discover())[0]?.generation);
  assert.equal(session.id, sessionKey("local", "process", "30"));
  assert.deepEqual(session.capabilities, { read: false, prompt: false, interrupt: false, terminal: false });
  sessionSchema.parse(session);
  await assert.rejects(adapter.read(session), /discovery-only/);
  await assert.rejects(adapter.send(session, "text"), /read-only/);
  await assert.rejects(adapter.interrupt(session), /read-only/);
});

test("Copilot identification checks executable/entry point, not arbitrary arguments", () => {
  assert.equal(isCopilot("/opt/copilot (deleted)", ["copilot", "--resume", "secret"]), true);
  assert.equal(isCopilot("/usr/bin/node", ["node", "/opt/node_modules/@github/copilot/index.js"]), true);
  assert.equal(isCopilot("/usr/bin/node", ["node", "/opt/mcp-server.js", "copilot"]), false);
  assert.equal(isCopilot("/bin/bash", ["bash", "-c", "copilot"]), false);
  assert.equal(isCopilot("/bin/grep", ["grep", "copilot"]), false);
  for (const arg of ["--mcp-server", "--headless", "--subagent", "--sub-agent=x", "--acp", "mcp"]) {
    assert.equal(isCopilot("/opt/copilot", ["copilot", arg]), false, arg);
  }
});

function procStat(pid: number, start: string) {
  const fields = ["S", "1", String(pid), String(pid), "34817", String(pid), ...Array<string>(13).fill("0"), start, "0"];
  return `${pid} (name with ) parentheses) ${fields.join(" ")}\n`;
}

test("Linux /proc fixtures restrict UID, redact argv, and bind generation to boot/start time", async () => {
  const root = await mkdtemp(join(tmpdir(), "abr-proc-"));
  try {
    await mkdir(join(root, "sys/kernel/random"), { recursive: true });
    await writeFile(join(root, "sys/kernel/random/boot_id"), "12345678-1234-1234-1234-123456789abc\n");
    for (const pid of [101, 102, 103]) {
      const directory = join(root, String(pid));
      await mkdir(directory);
      const uid = process.getuid!() + (pid === 102 ? 1 : 0);
      await writeFile(join(directory, "status"), `Name:\tcopilot\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
      await writeFile(join(directory, "stat"), procStat(pid, "123"));
      await writeFile(join(directory, "cmdline"), "copilot\0--resume\0PRIVATE-SESSION-DATA\0");
      await symlink(pid === 103 ? "/usr/bin/bash" : "/opt/copilot", join(directory, "exe"));
      await symlink("/safe/project", join(directory, "cwd"));
    }
    const source = new LinuxProcesses(root);
    assert.equal((await source.inspect(101))?.start, "123");
    const adapter = new ProcessAdapter({ machineId: "local" }, { processes: source });
    const first = await adapter.discover();
    assert.equal(first.length, 1);
    assert.equal(first[0]?.pid, 101);
    assert.equal(first[0]?.generation, (await adapter.discover())[0]?.generation);
    assert.doesNotMatch(JSON.stringify(first), /PRIVATE-SESSION-DATA|--resume|cmdline|environ/);
    await writeFile(join(root, "101/stat"), procStat(101, "124"));
    assert.notEqual(first[0]?.generation, (await adapter.discover())[0]?.generation);
    await writeFile(join(root, "101/status"), "Uid:\t0\t0\t0\t0\n");
    if (process.getuid!() !== 0) assert.equal((await adapter.discover()).length, 0);
    await assert.rejects(new LinuxProcesses(join(root, "absent")).list(), /adapter unavailable/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("tmux discovery scopes duplicate pane IDs by default/configured socket and uses stable generations", async () => {
  const { adapter, calls } = tmuxFixture(false, ["/tmp/extra", "/tmp/extra", "/tmp/default"]);
  const sessions = await adapter.discover();
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0]?.id, sessions[1]?.id);
  for (const session of sessions) {
    sessionSchema.parse(session);
    assert.equal(session.id, sessionKey("machine", "tmux", session.nativeSessionId));
    assert.equal(session.pid, 30);
    assert.equal(session.activity, "unknown");
    assert.deepEqual(session.capabilities, { read: true, prompt: false, interrupt: false, terminal: true });
  }
  assert.equal(sessions[0]?.generation, (await adapter.discover())[0]?.generation);
  assert.ok(calls.every(({ options }) => options.timeout === limits.timeout && options.maxBuffer === limits.maxBuffer));
  assert.match(adapter.limitations.join(" "), /cannot make.*atomic/);
});

test("tmux does not trust foreground names or enumerate arbitrary shells", async () => {
  const fixture = tmuxFixture();
  fixture.processes.put(30, { copilot: false });
  assert.deepEqual(await fixture.adapter.discover(), []);
  fixture.processes.put(30, { copilot: true, foregroundGroup: 99 });
  assert.deepEqual(await fixture.adapter.discover(), []);
});

test("unavailable terminal binaries raise actionable errors; an absent tmux server is empty", async () => {
  const runner: CommandRunner = async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); };
  for (const adapter of [
    new TmuxAdapter({ machineId: "m" }, { runner }),
    new HerdrAdapter({ machineId: "m" }, { runner }),
  ]) await assert.rejects(adapter.discover(), /adapter unavailable: executable.*install.*PATH/);
  const noServer: CommandRunner = async () => {
    throw Object.assign(new Error("exit 1"), { code: 1, stderr: "no server running on /tmp/default\n" });
  };
  assert.deepEqual(await new TmuxAdapter({ machineId: "m" }, { runner: noServer }).discover(), []);
  const denied: CommandRunner = async () => {
    throw Object.assign(new Error("permission denied"), { code: 1, stderr: "permission denied" });
  };
  await assert.rejects(new TmuxAdapter({ machineId: "m" }, { runner: denied }).discover(), /permission denied/);
});

test("tmux and Herdr input are disabled by default, even if caller changes capabilities", async () => {
  for (const fixture of [tmuxFixture(), herdrFixture()]) {
    const [session] = await fixture.adapter.discover();
    assert.ok(session);
    session.capabilities.prompt = true;
    await assert.rejects(fixture.adapter.send(session, "hello"), /input is disabled/);
    await assert.rejects(fixture.adapter.interrupt(session), /input is disabled/);
  }
});

test("tmux literal input uses a private stdin buffer, preserves newlines, and submits separately", async () => {
  const fixture = tmuxFixture(true);
  const [session] = await fixture.adapter.discover();
  assert.ok(session);
  const text = "--help ; $(touch /never)\nquotes ' \" \\\tand unicode \u4e2d";
  await fixture.adapter.send(session, text);
  const load = fixture.calls.find((call) => call.args.includes("load-buffer"));
  assert.equal(load?.options.input, text);
  assert.ok(fixture.calls.every((call) => !call.args.includes(text)));
  const paste = fixture.calls.find((call) => call.args.includes("paste-buffer"));
  assert.ok(paste?.args.includes("-p"));
  assert.ok(paste?.args.includes("-r"));
  assert.ok(paste?.args.includes("-d"));
  assert.deepEqual(fixture.calls.at(-1)?.args.slice(-4), ["send-keys", "-t", "%1", "Enter"]);
  await fixture.adapter.interrupt(session);
  assert.equal(fixture.calls.at(-1)?.args.at(-1), "C-c");
  assert.equal(await fixture.adapter.read(session), "visible screen\n");
});

test("terminal input rejects controls, oversized prompts, and forged target identities", async () => {
  for (const fixture of [tmuxFixture(true), herdrFixture(true)]) {
    const [session] = await fixture.adapter.discover();
    assert.ok(session);
    for (const text of ["", "\x00bad", "\x1b[A", "\r", "x".repeat(65537)]) {
      await assert.rejects(fixture.adapter.send(session, text), /Prompt must/);
    }
    for (const changed of [{ generation: "old" }, { machineId: "other" }, { id: "other" }, { pid: 999 }]) {
      await assert.rejects(fixture.adapter.send({ ...session, ...changed }, "text"), /Stale or unknown/);
    }
  }
});

test("tmux refuses reused PIDs, exited Copilot, switched foreground, mode and synchronized input", async () => {
  for (const change of [
    (f: ReturnType<typeof tmuxFixture>) => f.processes.put(30, { identity: "new-start" }),
    (f: ReturnType<typeof tmuxFixture>) => f.processes.records.delete(30),
    (f: ReturnType<typeof tmuxFixture>) => f.processes.put(20, { foregroundGroup: 20 }),
    (f: ReturnType<typeof tmuxFixture>) => f.processes.put(30, { copilot: false }),
    (f: ReturnType<typeof tmuxFixture>) => f.setMode("1"),
    (f: ReturnType<typeof tmuxFixture>) => f.setSync("1"),
    (f: ReturnType<typeof tmuxFixture>) => f.setInputOff("1"),
  ]) {
    const fixture = tmuxFixture(true);
    const [session] = await fixture.adapter.discover();
    assert.ok(session);
    change(fixture);
    await assert.rejects(fixture.adapter.send(session, "text"), /Stale|Unsafe/);
    await assert.rejects(fixture.adapter.interrupt(session), /Stale|Unsafe/);
    assert.ok(!fixture.calls.some((call) => call.args.includes("load-buffer") || call.args.includes("send-keys")));
  }
});

test("tmux rechecks after staging text and removes only its own buffer on stale target", async () => {
  const fixture = tmuxFixture(true);
  const [session] = await fixture.adapter.discover();
  assert.ok(session);
  fixture.onLoad(() => fixture.processes.records.delete(30));
  await assert.rejects(fixture.adapter.send(session, "text"), /Stale/);
  assert.ok(!fixture.calls.some((call) => call.args.includes("paste-buffer")));
  assert.ok(fixture.calls.at(-1)?.args.includes("delete-buffer"));
  assert.match(fixture.calls.at(-1)?.args.at(-1) ?? "", /^abr-/);
});

test("tmux does not send Enter after Copilot exits during paste delivery", async () => {
  const fixture = tmuxFixture(true);
  const [session] = await fixture.adapter.discover();
  assert.ok(session);
  fixture.onPaste(() => fixture.processes.records.delete(30));
  await assert.rejects(fixture.adapter.send(session, "text"), /Stale/);
  assert.ok(fixture.calls.some((call) => call.args.includes("paste-buffer")));
  assert.ok(!fixture.calls.some((call) => call.args.includes("send-keys")));
});

test("terminal discovery excludes sockets not owned by the authorized user", async () => {
  const tmux = tmuxFixture();
  const herdr = herdrFixture();
  const denied: SocketInspector = async () => undefined;
  assert.deepEqual(await new TmuxAdapter({ machineId: "m", sockets: ["/other/socket"] }, {
    runner: tmux.runner, processes: tmux.processes, inspectSocket: denied,
  }).discover(), []);
  assert.deepEqual(await new HerdrAdapter({ machineId: "m" }, {
    runner: herdr.runner, processes: herdr.processes, inspectSocket: denied, request: herdr.request,
  }).discover(), []);
  assert.equal(herdr.requests.length, 0);
  assert.ok(!tmux.calls.some((call) => call.args.includes("/other/socket")));
});

test("Herdr accepts alphanumeric public pane IDs without losing session scoping", async () => {
  const fixture = herdrFixture();
  const request: HerdrRequester = async (socket, input) => {
    const response = JSON.parse(await fixture.request(socket, input));
    if (input.method === "session.snapshot") response.result.snapshot.panes[0].pane_id = "wA:pB";
    return JSON.stringify(response);
  };
  const adapter = new HerdrAdapter({ machineId: "m" }, {
    runner: fixture.runner, processes: fixture.processes, inspectSocket: ownedSocket, request,
  });
  const sessions = await adapter.discover();
  assert.equal(sessions.length, 2);
  assert.equal(JSON.parse(sessions[0]!.nativeSessionId)[1], "wA:pB");
});

test("Herdr parses scoped snapshots and verifies foreground PIDs despite absent TTY metadata", async () => {
  const fixture = herdrFixture();
  const sessions = await fixture.adapter.discover();
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0]?.nativeSessionId, sessions[1]?.nativeSessionId);
  for (const session of sessions) {
    sessionSchema.parse(session);
    assert.equal(session.activity, "unknown");
    assert.equal(session.id, sessionKey("machine", "herdr", session.nativeSessionId));
    assert.doesNotMatch(JSON.stringify(session), /private command line/);
  }
  assert.equal(sessions[0]?.generation, (await fixture.adapter.discover())[0]?.generation);
  assert.deepEqual(fixture.calls[0]?.args, ["session", "list", "--json"]);
  assert.ok(fixture.requests.some(({ socket }) => socket === "/tmp/herdr-named.sock"));
  fixture.report(999);
  assert.deepEqual(await fixture.adapter.discover(), []);
});

test("Herdr uses only visible reads and one literal send_input with Enter in the named session", async () => {
  const fixture = herdrFixture(true);
  const session = (await fixture.adapter.discover())[1];
  assert.ok(session);
  assert.equal(await fixture.adapter.read(session), "Herdr visible screen\n");
  const reads = fixture.requests.filter(({ request }) => request.method === "pane.read");
  assert.deepEqual(reads[0]?.request.params, { pane_id: "w1:p1", source: "visible", format: "text" });
  const text = "--session other; $(false)\n'\"literal";
  await fixture.adapter.send(session, text);
  const input = fixture.requests.filter(({ request }) => request.method === "pane.send_input");
  assert.equal(input.length, 1);
  assert.equal(input[0]?.socket, "/tmp/herdr-named.sock");
  assert.deepEqual(input[0]?.request.params, { pane_id: "w1:p1", text, keys: ["enter"] });
  await fixture.adapter.interrupt(session);
  assert.deepEqual(fixture.requests.at(-1)?.request.params, { pane_id: "w1:p1", keys: ["ctrl+c"] });
});

test("Herdr rejects stale or unowned foreground processes and malformed/error/wrong-pane API replies", async () => {
  for (const change of [
    (f: ReturnType<typeof herdrFixture>) => f.processes.put(30, { identity: "new" }),
    (f: ReturnType<typeof herdrFixture>) => f.processes.records.delete(30),
    (f: ReturnType<typeof herdrFixture>) => f.processes.put(30, { copilot: false }),
    (f: ReturnType<typeof herdrFixture>) => f.processes.put(20, { foregroundGroup: 99 }),
  ]) {
    const fixture = herdrFixture(true);
    const [session] = await fixture.adapter.discover();
    assert.ok(session);
    change(fixture);
    await assert.rejects(fixture.adapter.send(session, "text"), /Stale/);
    assert.ok(!fixture.requests.some(({ request }) => request.method === "pane.send_input"));
  }
  const fixture = herdrFixture();
  const [session] = await fixture.adapter.discover();
  assert.ok(session);
  fixture.readPane("w2:p2");
  await assert.rejects(fixture.adapter.read(session), /pane mismatch/);
  fixture.corrupt();
  await assert.rejects(fixture.adapter.discover(), /Invalid Herdr/);
  const failed = herdrFixture();
  failed.fail();
  await assert.rejects(failed.adapter.discover(), /pane_not_found/);
});

test("socket replacement invalidates discovered terminal sessions", async () => {
  let identity = "first";
  const socketInfo: SocketInspector = async (path) => ({ path, identity });
  const tmux = tmuxFixture(true);
  const herdr = herdrFixture(true);
  const adapters = [
    new TmuxAdapter({ machineId: "m", allowInput: true }, {
      runner: tmux.runner, processes: tmux.processes, inspectSocket: socketInfo,
    }),
    new HerdrAdapter({ machineId: "m", allowInput: true }, {
      runner: herdr.runner, processes: herdr.processes, inspectSocket: socketInfo, request: herdr.request,
    }),
  ];
  for (const adapter of adapters) {
    identity = "first";
    const [session] = await adapter.discover();
    assert.ok(session);
    identity = "replacement";
    await assert.rejects(adapter.send(session, "text"), /Stale/);
  }
});

test("async execFile passes arguments literally and bounds failing commands without leaking argv", async () => {
  const text = "$(false);\n--help";
  const result = await runCommand(process.execPath, ["-e", "process.stdout.write(process.argv[1])", text], limits);
  assert.equal(result.stdout, text);
  await assert.rejects(
    runCommand(process.execPath, ["-e", "process.exit(3)", "PRIVATE-ARGUMENT"], limits),
    (error: Error) => /Command failed/.test(error.message) && !error.message.includes("PRIVATE-ARGUMENT"),
  );
  await assert.rejects(runCommand(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { ...limits, timeout: 30 }));
  await assert.rejects(runCommand(process.execPath, ["-e", "console.log('x'.repeat(1000))"], { ...limits, maxBuffer: 10 }));
});

test("Herdr JSON socket transport frames literal newlines and handles incomplete responses", async () => {
  const directory = await mkdtemp(join(tmpdir(), "abr-herdr-"));
  const path = join(directory, "test.sock");
  let incomplete = false;
  let received: HerdrRequest | undefined;
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      if (!buffer.includes("\n")) return;
      received = JSON.parse(buffer) as HerdrRequest;
      if (incomplete) socket.end('{"unfinished":');
      else socket.end(JSON.stringify({ id: received.id, result: { type: "ok" } }) + "\n");
    });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
    assert.ok(await inspectSocket(path));
    const request = { id: "test", method: "pane.send_input", params: { pane_id: "w1:p1", text: "a\nb", keys: ["enter"] } };
    const response = await requestHerdr(path, request);
    assert.deepEqual(received, request);
    assert.equal(JSON.parse(response).result.type, "ok");
    incomplete = true;
    await assert.rejects(requestHerdr(path, request), /complete JSON response/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
