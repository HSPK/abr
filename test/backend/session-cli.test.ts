import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initialize } from "../../dist/shared/config.js";
import { commandSchema, type Command, type CommandResult, type Session } from "../../dist/protocol.js";
import { selectSession } from "../../dist/cli/session-cli.js";
import { validateTarget } from "../../dist/sessions/commands.js";

const execute = promisify(execFile);
const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
function session(nativeSessionId: string): Session {
  return {
    id: `machine:extension:${nativeSessionId}`, nativeSessionId, generation: "generation-1", machineId: "machine",
    adapter: "extension", title: nativeSessionId, cwd: "/fixture", connected: true, activity: "idle",
    updatedAt: new Date().toISOString(), extensionVersion: "0.1.0",
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false,
      input: { modes: ["immediate", "enqueue"], defaultMode: "immediate",
        slashCommands: [{ name: "model", description: "Change model", usage: "/model [id]" }] } },
  };
}

test("session selection rejects empty, missing and ambiguous targets without guessing", () => {
  const first = session("first"), second = session("second");
  assert.equal(selectSession([first, second], first.id), first);
  assert.equal(selectSession([first, second], "x7nFwC-l"), first);
  assert.throws(() => selectSession([first, session("x7nFwC-l")], "x7nFwC-l"), /Ambiguous/);
  assert.equal(selectSession([first, second], "first"), first);
  assert.throws(() => selectSession([first, second], "extension"), /Ambiguous/);
  assert.throws(() => selectSession([first], " "), /must not be empty/);
  assert.throws(() => selectSession([first], "absent"), /not found/);
  assert.throws(() => selectSession([first, { ...first, id: "another:extension:first", machineId: "another" }], "first"), /Ambiguous/);
});

test("native prompts preserve literal input without turning slash commands into prompts", () => {
  for (const adapter of ["claude", "codex", "extension"] as const) {
    const target = { ...session("first"), adapter, id: `machine:${adapter}:first` };
    const store = { getSession: () => target, pendingPayloadBytes: () => 0 };
    const validate = (text: string, literal?: true) => validateTarget(store, {
      id: "fixture", sessionId: target.id, generation: target.generation, kind: "prompt", text, literal,
    });
    for (const text of ["  /tmp/notes.txt check this", "review @src/app.ts", "!important"]) {
      if (adapter === "extension") assert.throws(() => validate(text), /Slash commands|local Copilot terminal/);
      else assert.equal(validate(text), target);
    }
    assert.throws(() => validate("/model /tmp/file"), /Slash commands/);
    if (adapter === "extension") assert.throws(() => validate("/tmp", true), /Literal slash/);
    else for (const path of ["/", "/tmp", "/README.md", "/my folder/file", "/tmp\\ folder/file"]) {
      assert.equal(validate(path, true), target);
    }
  }
});

test("session subcommands read metadata and issue exact one-shot commands through authenticated HTTP", async context => {
  const home = await mkdtemp(join(process.cwd(), ".erga-session-cli-"));
  const config = await initialize(home);
  const sessions = [session("first"), session("second")];
  const commands: Command[] = [];
  const notifications: unknown[] = [];
  const credentials: string[] = [];
  let status: CommandResult["status"] = "accepted";
  let changeBinding = false;
  const fileToken = "c".repeat(64);
  const server = createServer((request, response) => {
    void (async () => {
      const credential = request.headers.authorization ?? "";
      credentials.push(credential);
      if (![config.server.token, config.daemon.token, fileToken].some(token => credential === `Bearer ${token}`)) {
        response.writeHead(401).end(JSON.stringify({ error: "Unauthorized fixture request" }));
        return;
      }
      response.setHeader("content-type", "application/json");
      if (request.method === "GET" && request.url === "/api/sessions") {
        response.end(JSON.stringify({ sessions }));
        if (changeBinding) { sessions[0]!.generation = "generation-2"; changeBinding = false; }
        return;
      }
      if (request.method === "POST" && request.url === "/api/notifications/agent") {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const { id, ...notice } = JSON.parse(body);
        notifications.push(notice);
        response.end(JSON.stringify({ id, queued: 1 }));
        return;
      }
      if (request.method === "POST" && request.url === "/api/commands") {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const command = commandSchema.parse(JSON.parse(body));
        commands.push(command);
        const target = sessions.find(item => item.id === command.sessionId);
        if (!target || target.generation !== command.generation) {
          response.writeHead(409).end(JSON.stringify({ error: "Stale generation" }));
          return;
        }
        response.end(JSON.stringify({ result: {
          commandId: command.id, sessionId: command.sessionId, generation: command.generation, status,
          ...(["rejected", "delivery_unknown"].includes(status) ? { error: "Synthetic delivery failure" } : {}),
        } }));
        return;
      }
      response.writeHead(404).end(JSON.stringify({ error: "Unknown fixture route" }));
    })().catch(error => {
      response.writeHead(500).end(JSON.stringify({ error: String(error) }));
    });
  });
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  config.server.port = config.daemon.port = address.port;
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const tokenFile = join(home, "fixture-token");
  await writeFile(tokenFile, fileToken, { mode: 0o600 });
  const cli = async (...args: string[]) => (await execute(process.execPath, [cliPath, ...args], {
    env: { ...process.env, ABR_HOME: home, ABR_SERVER_TOKEN: config.server.token, ABR_DAEMON_TOKEN: config.daemon.token },
    timeout: 5000,
  })).stdout;
  assert.equal(JSON.parse(await cli("session", "list", "--json")).sessions.length, 2);
  assert.equal(credentials.at(-1), `Bearer ${config.server.token}`);
  assert.match(await cli("session", "list"), /Sessions \(2\)\n\s+idle\s+first/);
  assert.equal(JSON.parse(await cli("session", "--local", "info", "first", "--json")).id, sessions[0]!.id);
  assert.equal(credentials.at(-1), `Bearer ${config.daemon.token}`);
  assert.equal(JSON.parse(await cli("session", "info", "first", "--token-file", tokenFile, "--json")).extensionVersion, "0.1.0");
  assert.equal(credentials.at(-1), `Bearer ${fileToken}`);
  await cli("session", "list", "--server", `http://127.0.0.1:${address.port}`);
  const readableInfo = await cli("session", "info", "first");
  assert.match(readableInfo, /Session\n\s+Name\s+first/);
  assert.match(readableInfo, /Activity\s+idle/);
  assert.doesNotMatch(readableInfo, /"capabilities"/);
  assert.match(await cli("session", "send", "first", "One explicit prompt"), /Delivery\n\s+Status\s+accepted/);
  await cli("session", "send", "x7nFwC-l", "One queued prompt", "--mode", "enqueue");
  await cli("session", "send", "first", "/model fixture");
  await cli("session", "interrupt", "first");
  assert.deepEqual(commands.map(command => ({
    kind: command.kind, generation: command.generation,
    mode: command.kind === "prompt" ? command.mode : undefined,
  })), [
    { kind: "prompt", generation: "generation-1", mode: "immediate" },
    { kind: "prompt", generation: "generation-1", mode: "enqueue" },
    { kind: "slash", generation: "generation-1", mode: undefined },
    { kind: "interrupt", generation: "generation-1", mode: undefined },
  ]);
  assert.ok(commands.every(command => command.sessionId === sessions[0]!.id));
  assert.equal(new Set(commands.map(command => command.id)).size, 4);
  await assert.rejects(cli("session", "send", "first", "hello", "--mode", "auto"), /invalid/);
  await assert.rejects(cli("session", "send", "first", "/model fixture", "--mode", "enqueue"), /Queue mode applies only to prompts/);
  await assert.rejects(cli("session", "send", "extension", "hello"), /Ambiguous/);
  await assert.rejects(cli("session", "send", "first", "  "), /instruction/);
  sessions[0]!.connected = false;
  await assert.rejects(cli("session", "send", "first", "hello"), /offline/);
  sessions[0]!.connected = true;
  sessions[0]!.capabilities.interrupt = false;
  await assert.rejects(cli("session", "interrupt", "first"), /does not support interrupt/);
  sessions[0]!.capabilities.interrupt = true;
  assert.equal(commands.length, 4);
  changeBinding = true;
  await assert.rejects(cli("session", "send", "first", "Stale binding"), /Stale generation/);
  assert.equal(commands.length, 5);
  assert.equal(commands.at(-1)?.generation, "generation-1");
  for (const outcome of ["rejected", "delivery_unknown"] as const) {
    status = outcome;
    await assert.rejects(cli("session", "send", "first", "Do not retry", "--json"), error => {
      assert.ok(error && typeof error === "object" && "code" in error && "stdout" in error);
      assert.equal(error.code, 1);
      assert.equal(JSON.parse(String(error.stdout)).status, outcome);
      return true;
    });
  }
  assert.equal(commands.length, 7);
  const current = sessions[1]!;
  current.id = `${config.machineId}:extension:${current.nativeSessionId}`;
  const notify = (...args: string[]) => execute(process.execPath, [cliPath, "session", "notify", "Failed", "--json", ...args], {
    env: { ...process.env, ERGA_HOME: home, ERGA_SERVER_TOKEN: config.server.token, COPILOT_AGENT_SESSION_ID: current.nativeSessionId },
  });
  assert.equal(JSON.parse((await notify("--title", "Build")).stdout).queued, 1);
  await assert.rejects(notify("--session", sessions[0]!.id), /Only the current session/);
  assert.deepEqual(notifications, [{ sessionId: current.id, generation: current.generation, title: "Build", body: "Failed" }]);
  assert.equal(commands.length, 7);
  status = "accepted";
  const text = "/tmp/example compare with @src/app.ts";
  for (const adapter of ["claude", "codex"] as const) {
    const target = { ...session("path"), adapter, id: `machine:${adapter}:path` };
    sessions.push(target);
    await cli("session", "send", target.id, text, "--mode", "enqueue");
    const command = commands.at(-1);
    assert.ok(command?.kind === "prompt");
    assert.equal(command.sessionId, target.id);
    assert.equal(command.mode, "enqueue");
    assert.equal(command.text, text);
    await cli("session", "send", target.id, "  \\/my folder/file\nnext");
    const literal = commands.at(-1);
    assert.ok(literal?.kind === "prompt" && literal.literal);
    assert.equal(literal.text, "  /my folder/file\nnext");
  }
});

test("removed CLI entrypoints fail and bare command groups show help instead of running", async () => {
  const cli = async (...args: string[]) => (await execute(process.execPath, [cliPath, ...args], { timeout: 5000 })).stdout;
  for (const args of [["list"], ["connect", "session"], ["extension", "status"], ["session", "connect", "session"]]) {
    await assert.rejects(cli(...args), /unknown command/);
  }
  for (const args of [["server", "--host", "127.0.0.1"], ["daemon", "--offline"]]) {
    await assert.rejects(cli(...args), /unknown option/);
  }
  for (const name of ["server", "daemon", "session", "ext"]) {
    assert.match(await cli(name, "--help"), new RegExp(`Usage: erga ${name}`));
    await assert.rejects(cli(name), error => {
      assert.ok(error && typeof error === "object" && "code" in error && "stderr" in error);
      assert.equal(error.code, 1);
      assert.match(String(error.stderr), new RegExp(`Usage: erga ${name}`));
      return true;
    });
  }
});

test("server run accepts a browser-only login token file and fails explicitly for invalid configured files", async context => {
  const home = await mkdtemp(join(process.cwd(), ".erga-login-cli-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const config = await initialize(home);
  await writeFile(join(home, "config.json"), JSON.stringify({
    ...config, server: { ...config.server, loginTokenFile: join(home, "missing-browser-token") },
  }));
  const cli = async (...args: string[]) => (await execute(process.execPath, [cliPath, ...args], {
    env: { ...process.env, ABR_HOME: home }, timeout: 5000,
  })).stdout;
  assert.match(await cli("server", "run", "--help"), /--login-token-file <path>/);
  assert.doesNotMatch(await cli("daemon", "run", "--help"), /--login-token-file/);
  await assert.rejects(cli("server", "run"), /missing-browser-token/);
  const path = join(home, "invalid-token"), invalid = "invalid-private-fixture-value";
  await writeFile(path, invalid, { mode: 0o600 });
  await assert.rejects(cli("server", "run", "--login-token-file", path), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /one 32-1024 character ASCII bearer token/);
    assert.ok(!error.message.includes(invalid));
    return true;
  });
});
