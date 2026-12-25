import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { initialize } from "../../dist/shared/config.js";
import { ErgaClient } from "../../dist/client.js";
import { commandSchema, sessionAnnotationsSchema, type Session, type SessionAnnotations, type Command } from "../../dist/protocol.js";
import { workspaceQuerySchema, type WorkspaceQuery, type WorkspaceReply, type SessionLaunchSettings } from "../../dist/protocol/machine-workspace-protocol.js";
import { teamsControlSchema, type TeamsStatus } from "../../dist/protocol/teams-protocol.js";
import { favoriteMutationSchema } from "../../dist/protocol/favorites.js";
import { MAX_IMAGE_BYTES } from "../../extensions/copilot/image-input.mjs";
import { extensionReloadRequestSchema, type ExtensionReloadRequest } from "../../dist/protocol/session-extension-protocol.js";

const execute = promisify(execFile), cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

async function fixture(context: TestContext, projectAlias?: string) {
  const home = await mkdtemp(join(process.cwd(), ".abr-resource-cli-")), config = await initialize(home);
  const machineId = randomUUID(), nativeId = randomUUID();
  const session: Session = {
    id: `${machineId}:extension:${nativeId}`, machineId, nativeSessionId: nativeId, generation: "binding-1",
    adapter: "extension", title: "Fixture", cwd: "/fixture", connected: true, activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false, interactions: true, inspection: ["models", "todos"],
      input: { images: true, modes: ["immediate", "enqueue"], defaultMode: "immediate", slashCommands: [] } },
  };
  const sessions = [session], machines = [{ id: machineId, hostname: "fixture-host", connected: true },
    { id: randomUUID(), hostname: "empty-host", connected: true }];
  const paths: { method: string; url: string; authorization: string }[] = [], queries: WorkspaceQuery[] = [], commands: Command[] = [];
  const reloads: ExtensionReloadRequest[] = [];
  let settings: SessionLaunchSettings = { revision: 0, tmux: { mode: "isolated" } };
  let annotation: SessionAnnotations = { revision: 0, name: "", tags: [] };
  let teams: TeamsStatus = { status: "disconnected", revision: randomUUID(), sequence: 0, serverHost: "fixture", busy: false };
  let failure: "none" | "http" | "drop" | "mismatch" | "invalid" | "stale" = "none";
  const content = Buffer.from("original bytes\n\0fixture");
  const fingerprint = "b".repeat(64), requestId = "permission-1", accountId = "c".repeat(64);
  const server = createServer((request, response) => {
    void (async () => {
      paths.push({ method: request.method!, url: request.url!, authorization: request.headers.authorization ?? "" });
      if (request.headers.authorization !== `Bearer ${config.server.token}`) {
        response.writeHead(401).end(JSON.stringify({ error: "Unauthorized fixture request" })); return;
      }
      response.setHeader("content-type", "application/json");
      const url = new URL(request.url!, "http://fixture");
      const send = (value: unknown) => response.end(JSON.stringify(value));
      const input = async () => {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        return JSON.parse(body);
      };
      if (url.pathname === "/api/sessions") {
        const aliases = projectAlias ? [{ target: { kind: "project", machineId, cwd: "/fixture/api" }, name: projectAlias, revision: 1 }] : [];
        send({ sessions, machines, aliases, annotations: { [session.id]: annotation }, favorites: { revision: 0, items: [] }, privateServerField: "DO-NOT-PRINT" }); return;
      }
      if (url.pathname === `/api/machines/${machineId}/workspace`) {
        assert.equal(request.method, "POST");
        const query = workspaceQuerySchema.parse(await input()); queries.push(query);
        if (failure === "drop") { response.destroy(); return; }
        if (failure === "http") { response.writeHead(403); send({ error: "Synthetic permission failure" }); return; }
        if (failure === "invalid") { send({ operation: query.operation }); return; }
        if (failure === "stale") { response.writeHead(409); send({ error: "Launch settings changed" }); return; }
        let result: WorkspaceReply;
        switch (query.operation) {
          case "session-open": case "session-fork":
            result = { operation: query.operation, id: failure === "mismatch" ? randomUUID() : query.id,
              nativeSessionId: nativeId, cwd: "/fixture", launcher: query.launcher,
              attach: "SECRET-ATTACH TOKEN=private tmux attach" };
            break;
          case "session-capabilities":
            result = { operation: query.operation, available: true, fork: true, launchNames: true, root: "/fixture", settings,
              launchers: [{ id: "tmux", available: true }, { id: "herdr", available: true }] }; break;
          case "session-launch-settings":
            if (query.settings.revision !== settings.revision) { response.writeHead(409); send({ error: "Launch settings changed" }); return; }
            settings = { ...query.settings, revision: settings.revision + 1 };
            result = { operation: query.operation, settings }; break;
          case "herdr-sessions": result = { operation: query.operation, sessions: [{ name: "", running: true }] }; break;
          case "herdr-workspaces": result = { operation: query.operation, session: query.session, running: true, spaces: [{ id: "w1", name: "One" }] }; break;
          case "info": result = { operation: query.operation, root: "/fixture", shell: "/bin/sh", hostname: "fixture-host",
            platform: "linux", arch: "x64", uptimeSeconds: 1, terminalLimit: 8, terminals: [] }; break;
          case "directory": result = { operation: query.operation, root: "/fixture", path: "/fixture", parent: "/",
            revision: "directory-rev", total: 0, sort: query.sort ?? "name", order: query.order ?? "asc",
            offset: query.offset, nextOffset: null, entries: [] }; break;
          case "file": case "file-document":
            result = { operation: query.operation, path: query.path, content: "fixture contents", binary: false, size: 16, truncated: true }; break;
          case "file-window":
            result = { operation: query.operation, path: query.path, content: "fixture contents", binary: false, size: 16, truncated: true, startLine: query.line }; break;
          case "file-capabilities": result = { operation: query.operation, search: true, assets: true, lineWindows: true, fileServing: true }; break;
          case "file-serve":
            result = { operation: query.operation, path: "/fixture/report", root: "/fixture", name: "report",
              mime: "application/octet-stream", size: content.length, offset: failure === "mismatch" ? query.offset + 1 : query.offset, revision: "file-rev",
              data: content.subarray(query.offset, query.offset + Math.min(query.length, 7)).toString("base64") }; break;
          case "search": result = { operation: query.operation, id: query.id, path: "/fixture", truncated: true, cancelled: false, matches: [] }; break;
          case "search-cancel": case "terminal-close": result = { operation: query.operation, id: query.id }; break;
          case "terminal-open": result = { operation: query.operation, id: query.id, cwd: query.cwd ?? "/fixture" }; break;
          default: throw new Error(`Unexpected operation ${query.operation}`);
        }
        send(result); return;
      }
      if (url.pathname.endsWith("/annotations")) {
        assert.equal(request.method, "PUT");
        const query = sessionAnnotationsSchema.parse(await input());
        if (query.revision !== annotation.revision) { response.writeHead(409); send({ error: "Annotations changed" }); return; }
        annotation = { ...query, revision: query.revision + 1 }; send({ annotations: annotation }); return;
      }
      if (url.pathname === "/api/favorites") {
        assert.equal(request.method, "PUT");
        const query = favoriteMutationSchema.parse(await input());
        send({ favorites: { revision: 1, items: query.starred ? [query.target] : [] } }); return;
      }
      if (url.pathname.endsWith("/inspect")) {
        assert.equal(url.searchParams.get("generation"), session.generation);
        send({ sessionId: session.id, generation: session.generation, snapshot: { kind: url.searchParams.get("kind"), truncated: false, total: 0, rows: [] } }); return;
      }
      if (url.pathname.endsWith("/interactions")) {
        assert.equal(url.searchParams.get("generation"), session.generation);
        send({ sessionId: session.id, generation: session.generation, incomplete: false,
          requests: [{ requestId, fingerprint, kind: "permission", title: "Allow fixture?", message: "Once only", canRespond: true }] }); return;
      }
      if (url.pathname.endsWith("/events/event-one")) {
        send({ sequence: 1, event: { id: "event-one", sessionId: session.id, generation: "native:native-epoch",
          type: "user.message", timestamp: new Date().toISOString(), data: { content: "full event contents" } }, historyEpoch: "native-epoch" }); return;
      }
      if (url.pathname.endsWith("/tool-calls/tool-one")) {
        send({ status: "found", tool: { toolCallId: "tool-one", agentId: "agent-one", output: "explicit tool output" }, historyEpoch: "native-epoch" }); return;
      }
      if (url.pathname === "/api/sessions/extensions/reload") {
        assert.equal(request.method, "POST");
        const query = extensionReloadRequestSchema.parse(await input()); reloads.push(query);
        if (failure === "drop") { response.destroy(); return; }
        if (failure === "http") { response.writeHead(403); send({ error: "Synthetic permission failure" }); return; }
        if (failure === "invalid") { send({ results: [] }); return; }
        send({ results: query.targets.map(target => failure === "stale"
          ? { ...target, status: "not_sent", error: "Session changed; select it again" }
          : { ...target, status: "submitted", receipt: {
            commandId: target.commandId, sessionId: target.sessionId,
            generation: failure === "mismatch" ? "wrong-generation" : target.generation, status: "queued",
          } }) });
        return;
      }
      if (url.pathname === "/api/commands") {
        const query = commandSchema.parse(await input()); commands.push(query);
        send({ result: { commandId: query.id, sessionId: query.sessionId, generation: query.generation, status: "accepted" } }); return;
      }
      if (url.pathname.startsWith("/api/commands/")) {
        const id = url.pathname.split("/").at(-1);
        send({ command: { id, sessionId: session.id, generation: session.generation, kind: "prompt" },
          pendingCommand: { id, sessionId: session.id, generation: session.generation, kind: "prompt", text: "PRIVATE-PENDING-PAYLOAD" },
          fingerprint: "PRIVATE-FINGERPRINT", result: { commandId: id, sessionId: session.id, generation: session.generation, status: "accepted" } }); return;
      }
      if (["events", "user-messages", "search"].some(endpoint => url.pathname.endsWith(`/${endpoint}`))) {
        const page = { cursor: 0, oldestCursor: null, highWatermark: 0, hasEarlier: false, hasMore: false, historyEpoch: "native-epoch" };
        send({ ...page, ...(url.pathname.endsWith("user-messages") ? { messages: [] } : { events: [] }) }); return;
      }
      if (url.pathname === "/api/teams/accounts") {
        send({ status: "user", accounts: [{ name: "fixture@example.com", type: "user", current: false, id: accountId }] }); return;
      }
      if (url.pathname === "/api/teams") {
        if (request.method === "GET") { send(teams); return; }
        const query = teamsControlSchema.parse(await input());
        assert.equal(query.expectedRevision, teams.revision);
        teams = { status: query.action === "connect" ? "connecting" : "disconnected", revision: randomUUID(), sequence: teams.sequence + 1,
          serverHost: "fixture", busy: false, operationId: query.id, accountId: query.accountId ?? teams.accountId,
          ...(query.action === "connect" ? { sessionId: query.sessionId, generation: query.generation, accountId: query.accountId } : {}) };
        send(teams); return;
      }
      response.writeHead(404); send({ error: "Unexpected fixture route" });
    })().catch(error => { response.writeHead(500).end(JSON.stringify({ error: String(error) })); });
  });
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  config.server.port = config.daemon.port = address.port;
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const cli = async (...args: string[]) => (await execute(process.execPath, [cliPath, ...args], {
    env: { ...process.env, ABR_HOME: home, ABR_SERVER_TOKEN: config.server.token, ABR_DAEMON_TOKEN: config.server.token }, timeout: 10000,
  })).stdout;
  const tokenFile = join(home, "token");
  await writeFile(tokenFile, config.server.token, { mode: 0o600 });
  return { home, cli, client: new ErgaClient(`http://127.0.0.1:${address.port}`, config.server.token),
    session, sessions, machines, machineId, queries, paths, commands, fingerprint, requestId, accountId, content,
    tokenFile, reloads,
    fail: (mode: typeof failure) => { failure = mode; } };
}

test("extension reload CLI registers help and preserves exact batch targets, connection options and output", async context => {
  const f = await fixture(context);
  assert.match(await f.cli("session", "extension", "reload", "--help"), /--all[\s\S]*--machine[\s\S]*--json/);
  const json = JSON.parse(await f.cli("session", "--local", "extension", "reload", f.session.nativeSessionId, "--json"));
  assert.equal(json.results[0].receipt.status, "queued");
  assert.deepEqual(f.reloads[0], { targets: [{
    commandId: json.results[0].commandId, sessionId: f.session.id, generation: "binding-1",
  }] });
  const text = await f.cli("session", "--server", f.client.url, "--token-file", f.tokenFile,
    "extension", "reload", "--all", "--machine", "fixture-host");
  assert.match(text, /Extension reload[\s\S]*Generation[\s\S]*Command[\s\S]*queued/);
  assert.match(text, /No automatic retries/);
  assert.doesNotMatch(text, /DO-NOT-PRINT|PRIVATE|Bearer/);
  assert.equal(f.paths.filter(path => path.url === "/api/sessions/extensions/reload").length, 2);
  assert.equal(f.paths.filter(path => path.url === "/api/sessions").length, 2, "one inventory read per batch");
  assert.equal(f.commands.length, 0);
});

test("extension reload resolves all targets before mutation and rejects ambiguous, duplicate or unbounded batches", async context => {
  const f = await fixture(context);
  f.sessions.push({ ...f.session, id: `${f.machineId}:extension:other`, nativeSessionId: "other" });
  for (const args of [[], ["--all", f.session.id], ["--machine", "fixture-host", f.session.id],
    [f.session.id, f.machineId], [f.session.id, f.session.nativeSessionId]]) {
    await assert.rejects(f.cli("session", "extension", "reload", ...args));
  }
  assert.equal(f.reloads.length, 0);
  for (let index = 0; index < 64; index++) f.sessions.push({ ...f.session, id: `extra-${index}`, nativeSessionId: `extra-${index}` });
  await assert.rejects(f.cli("session", "extension", "reload", "--all"));
  assert.equal(f.reloads.length, 0);
});

test("extension reload prints per-target failures and never retries ambiguous HTTP mutations", async context => {
  const f = await fixture(context);
  f.fail("stale");
  await assert.rejects(f.cli("session", "extension", "reload", f.session.id, "--json"), error => {
    assert.ok(error instanceof Error && "stdout" in error);
    assert.equal(JSON.parse(String(error.stdout)).results[0].status, "not_sent");
    return true;
  });
  for (const failure of ["drop", "mismatch", "invalid"] as const) {
    f.fail(failure);
    await assert.rejects(f.client.reloadExtensions({ targets: [{
      commandId: randomUUID(), sessionId: f.session.id, generation: f.session.generation,
    }] }), /unconfirmed[\s\S]*[Nn]o automatic retry|[Nn]o automatic retry[\s\S]*command IDs/);
  }
  f.fail("http");
  await assert.rejects(f.cli("session", "extension", "reload", f.session.id), /Synthetic permission failure/);
  assert.equal(f.reloads.length, 5);
});

test("launch CLI updates the default browser launcher without replacing tmux settings", async context => {
  const f = await fixture(context);
  assert.match(await f.cli("session", "launch", "settings", "--help"), /--default-launcher/);
  const result = JSON.parse(await f.cli("session", "launch", "settings", f.machineId,
    "--revision", "0", "--default-launcher", "herdr", "--json"));
  assert.equal(result.settings.defaultLauncher, "herdr");
  assert.deepEqual(result.settings.tmux, { mode: "isolated" });
  assert.deepEqual(f.queries.at(-1), { operation: "session-launch-settings",
    settings: { revision: 0, defaultLauncher: "herdr", tmux: { mode: "isolated" } } });
  await assert.rejects(f.cli("session", "launch", "settings", f.machineId, "--default-launcher", "tmux"), /requires --revision/);
  await assert.rejects(f.cli("session", "launch", "settings", f.machineId, "--revision", "1", "--default-launcher", "other"));
});

test("launch CLI resolves relative project aliases on the target machine and defaults Herdr labels", async context => {
  const f = await fixture(context, "Payments API");
  await f.cli("session", "create", f.machineId, "--cwd", "api", "--launcher", "herdr", "--herdr-session", "");
  const query = f.queries.at(-1);
  assert.ok(query?.operation === "session-open");
  assert.deepEqual(query.names, { project: "Payments API" });
  assert.deepEqual(query.herdr, { session: "", space: { mode: "new", name: "Payments API" }, tab: `New session · ${query.id.slice(0, 8)}` });
  assert.equal(query.cwd, "api");
});

test("launch CLI registers help and sends exact create/fork/settings/Herdr requests with safe receipts", async context => {
  const f = await fixture(context);
  assert.match(await f.cli("session", "--help"), /create[\s\S]*fork[\s\S]*launch/);
  assert.match(await f.cli("session", "create", "--help"), /--cwd[\s\S]*--launcher[\s\S]*--herdr-new-session/);
  assert.match(await f.cli("session", "launch", "--help"), /capabilities[\s\S]*settings[\s\S]*herdr-sessions/);
  const receipt = JSON.parse(await f.cli("session", "--local", "create", "fixture-host", "--cwd", "/project", "--json"));
  assert.equal(receipt.sessionId, f.session.id);
  assert.equal(receipt.nativeSessionId, f.session.nativeSessionId);
  assert.equal(receipt.attach, undefined);
  assert.doesNotMatch(JSON.stringify(receipt), /SECRET|private|DO-NOT-PRINT/);
  assert.deepEqual(f.queries.at(-1), { operation: "session-open", id: receipt.id, cwd: "/project", launcher: "tmux" });
  const text = await f.cli("session", "fork", f.session.nativeSessionId);
  assert.match(text, /Session launch[\s\S]*nativeSessionId[\s\S]*sessionId/);
  assert.doesNotMatch(text, /SECRET|attach|TOKEN/);
  const fork = f.queries.at(-1);
  assert.ok(fork?.operation === "session-fork");
  assert.deepEqual(fork.source, { sessionId: f.session.id, generation: f.session.generation });
  assert.equal(JSON.parse(await f.cli("session", "launch", "capabilities", f.machineId, "--json")).fork, true);
  assert.equal(JSON.parse(await f.cli("session", "launch", "settings", f.machineId, "--json")).revision, 0);
  assert.equal(JSON.parse(await f.cli("session", "launch", "settings", f.machineId, "--revision", "0",
    "--tmux-mode", "shared", "--tmux-socket", "work", "--tmux-session", "agents", "--json")).settings.revision, 1);
  assert.deepEqual(f.queries.at(-1), { operation: "session-launch-settings", settings: { revision: 0,
    tmux: { mode: "shared", socket: "work", session: "agents" } } });
  await assert.rejects(f.cli("session", "launch", "settings", f.machineId, "--revision", "0", "--tmux-mode", "isolated"), /Launch settings changed/);
  await f.cli("session", "launch", "herdr-sessions", f.machineId);
  await f.cli("session", "launch", "herdr-workspaces", f.machineId, "--herdr-session", "");
  assert.deepEqual(f.queries.at(-1), { operation: "herdr-workspaces", session: "" });
  await f.cli("session", "create", f.machineId, "--launcher", "herdr", "--herdr-session", "research", "--herdr-new-session",
    "--herdr-new-space", "Research", "--herdr-tab", "Agent");
  const herdr = f.queries.at(-1);
  assert.ok(herdr?.operation === "session-open");
  assert.deepEqual(herdr.herdr, { session: "research", sessionMode: "new", space: { mode: "new", name: "Research" }, tab: "Agent" });
  const before = f.queries.length;
  for (const args of [
    ["session", "create", f.machineId, "--launcher", "bad"],
    ["session", "create", f.machineId, "--tmux-mode", "shared"],
    ["session", "create", f.machineId, "--tmux-mode", "isolated", "--tmux-socket", "unexpected"],
    ["session", "create", f.machineId, "--herdr-tab", "mismatch"],
    ["session", "create", f.machineId, "--launcher", "herdr", "--herdr-new-session", "--herdr-tab", "A", "--herdr-new-space", "B"],
    ["session", "create", f.machineId, "--launcher", "herdr", "--herdr-space", "w1", "--herdr-new-space", "B", "--herdr-tab", "A"],
    ["session", "launch", "settings", f.machineId, "--tmux-mode", "isolated"],
    ["session", "launch", "settings", f.machineId, "--revision", "-1", "--tmux-mode", "isolated"],
    ["session", "launch", "settings", f.machineId, "--revision", "1.5", "--tmux-mode", "isolated"],
  ]) await assert.rejects(f.cli(...args));
  assert.equal(f.queries.length, before);
  f.sessions.push({ ...f.session, id: "another:extension:" + f.session.nativeSessionId, machineId: "another" });
  await assert.rejects(f.cli("session", "fork", f.session.nativeSessionId), /Ambiguous session/);
  f.machines.push({ id: randomUUID(), hostname: "fixture-host", connected: true });
  await assert.rejects(f.cli("session", "create", "fixture-host"), /Ambiguous machine/);
  assert.equal(f.queries.length, before);
  for (const mode of ["http", "drop", "mismatch", "invalid"] as const) {
    f.fail(mode);
    await assert.rejects(f.cli("session", "create", f.machineId, "--json"), mode === "http" ? /Synthetic permission failure/ : /unconfirmed|No automatic retry/);
    assert.equal(f.queries.length, before + ["http", "drop", "mismatch", "invalid"].indexOf(mode) + 1);
  }
});

test("machine CLI exposes bounded directory/file/search/download/terminal operations and validates parameters", async context => {
  const f = await fixture(context);
  assert.equal(JSON.parse(await f.cli("machine", "list", "--json")).machines.length, 2);
  assert.equal(JSON.parse(await f.cli("machine", "--server", f.client.url, "--token-file", f.tokenFile, "list", "--json")).machines.length, 2);
  assert.match(await f.cli("machine", "list"), /empty-host/);
  assert.match(await f.cli("machine", "workspace", "info", f.machineId), /root\s+\/fixture/);
  await f.cli("machine", "file", "list", f.machineId, "--path", "/other", "--offset", "200", "--revision", "rev",
    "--sort", "size", "--order", "desc", "--hidden", "--refresh", "--query", "README");
  assert.deepEqual(f.queries.at(-1), { operation: "directory", path: "/other", offset: 200, revision: "rev", sort: "size",
    order: "desc", hidden: true, refresh: true, q: "README" });
  const preview = JSON.parse(await f.cli("machine", "file", "read", f.machineId, "/file", "--line", "42", "--json"));
  assert.equal(preview.truncated, true); assert.equal(preview.startLine, 42);
  assert.match(await f.cli("machine", "file", "read", f.machineId, "/file", "--document"), /fixture contents/);
  assert.equal(f.queries.at(-1)?.operation, "file-document");
  await f.cli("machine", "file", "capabilities", f.machineId);
  const searchId = randomUUID();
  await f.cli("machine", "file", "search", f.machineId, "TODO", "--id", searchId, "--path", "/other", "--regex", "--case-sensitive", "--hidden", "--glob", "*.ts");
  const search = f.queries.at(-1);
  assert.ok(search?.operation === "search");
  assert.equal(search.id, searchId);
  assert.deepEqual({ ...search, id: "uuid" }, { operation: "search", id: "uuid", path: "/other", query: "TODO",
    regex: true, caseSensitive: true, hidden: true, glob: "*.ts" });
  await f.cli("machine", "file", "cancel", f.machineId, search.id);
  const output = join(f.home, "download");
  const download = JSON.parse(await f.cli("machine", "file", "download", f.machineId, "report", "--output", output, "--json"));
  assert.equal(download.size, f.content.length);
  assert.deepEqual(await readFile(output), f.content);
  const chunks = f.queries.filter(query => query.operation === "file-serve");
  assert.equal(chunks.length, 4);
  assert.ok(chunks.slice(1).every(query => query.operation === "file-serve" && query.revision === "file-rev"));
  await assert.rejects(f.cli("machine", "file", "download", f.machineId, "report", "--output", output), /EEXIST/);
  const terminal = JSON.parse(await f.cli("machine", "terminal", "open", f.machineId, "--cwd", "/project", "--cols", "80", "--rows", "24", "--json"));
  assert.deepEqual(f.queries.at(-1), { operation: "terminal-open", id: terminal.id, cwd: "/project", cols: 80, rows: 24 });
  await f.cli("machine", "terminal", "list", f.machineId);
  await f.cli("machine", "terminal", "close", f.machineId, terminal.id);
  assert.deepEqual(f.queries.at(-1), { operation: "terminal-close", id: terminal.id });
  const before = f.queries.length;
  for (const args of [
    ["file", "read", f.machineId, "/file", "--line", "0"],
    ["file", "read", f.machineId, "/file", "--line", "1", "--document"],
    ["file", "list", f.machineId, "--offset", "100001"],
    ["file", "search", f.machineId, ""],
    ["file", "cancel", f.machineId, "not-a-uuid"],
    ["terminal", "open", f.machineId, "--cols", "401"],
    ["terminal", "open", f.machineId, "--rows", "0"],
  ]) await assert.rejects(f.cli("machine", ...args));
  assert.equal(f.queries.length, before);
  f.fail("http");
  const partial = join(f.home, "partial");
  await assert.rejects(f.cli("machine", "file", "download", f.machineId, "report", "--cwd", "/fixture", "--output", partial), /Synthetic permission failure/);
  await assert.rejects(readFile(partial), /ENOENT/);
  f.fail("mismatch");
  await assert.rejects(f.cli("machine", "file", "download", f.machineId, "report", "--cwd", "/fixture", "--output", partial), /binding changed/);
  await assert.rejects(readFile(partial), /ENOENT/);
});

test("session tools preserve epoch/paging, revision, request fingerprints and receipt privacy", async context => {
  const f = await fixture(context);
  const history = JSON.parse(await f.cli("session", "history", f.session.nativeSessionId, "--tail", "--view", "conversation", "--limit", "25", "--history-epoch", "native-epoch", "--json"));
  assert.equal(history.historyEpoch, "native-epoch");
  const historyUrl = new URL(f.paths.at(-1)!.url, "http://fixture");
  assert.equal(historyUrl.pathname, `/api/sessions/${encodeURIComponent(f.session.id)}/events`);
  assert.equal(historyUrl.searchParams.get("limit"), "25");
  assert.equal(historyUrl.searchParams.get("tail"), "true");
  assert.equal(historyUrl.searchParams.get("historyEpoch"), "native-epoch");
  assert.equal(historyUrl.searchParams.get("view"), "conversation");
  assert.match(await f.cli("session", "event", f.session.nativeSessionId, "event-one", "--sequence", "1", "--history-epoch", "native-epoch"), /full event contents/);
  assert.equal(JSON.parse(await f.cli("session", "tool", f.session.nativeSessionId, "tool-one", "--agent-id", "agent-one",
    "--event-id", "event-one", "--history-epoch", "native-epoch", "--json")).tool.output, "explicit tool output");
  const toolUrl = new URL(f.paths.at(-1)!.url, "http://fixture");
  assert.equal(toolUrl.searchParams.get("agentId"), "agent-one"); assert.equal(toolUrl.searchParams.get("eventId"), "event-one");
  await assert.rejects(f.cli("session", "event", f.session.nativeSessionId, "event-one", "--history-epoch", "stale"), /Native history changed/);
  await f.cli("session", "messages", f.session.nativeSessionId, "--before", "12", "--snapshot", "50");
  await f.cli("session", "search", f.session.nativeSessionId, "hello & world", "--after", "0");
  assert.equal(new URL(f.paths.at(-1)!.url, "http://fixture").searchParams.get("q"), "hello & world");
  assert.equal(JSON.parse(await f.cli("session", "inspect", f.session.nativeSessionId, "models", "--json")).snapshot.kind, "models");
  await assert.rejects(f.cli("session", "inspect", f.session.nativeSessionId, "quota"), /advertise/);
  const requests = JSON.parse(await f.cli("session", "requests", f.session.nativeSessionId, "--json"));
  assert.equal(requests.requests[0].fingerprint, f.fingerprint);
  const receipt = JSON.parse(await f.cli("session", "respond", f.session.nativeSessionId, f.requestId, "--fingerprint", f.fingerprint,
    "--response", '{"action":"allow_once"}', "--json"));
  assert.equal(receipt.status, "accepted");
  assert.equal(f.commands.at(-1)?.kind, "respond");
  const response = f.commands.at(-1);
  assert.ok(response?.kind === "respond");
  assert.equal(response.requestFingerprint, f.fingerprint); assert.deepEqual(response.response, { action: "allow_once" });
  await assert.rejects(f.cli("session", "respond", f.session.nativeSessionId, f.requestId, "--fingerprint", "d".repeat(64),
    "--response", '{"action":"deny"}'), /changed/);
  assert.equal(f.commands.length, 1);
  const annotations = JSON.parse(await f.cli("session", "annotations", f.session.nativeSessionId, "--revision", "0", "--name", "Research",
    "--tags", "work,review", "--json"));
  assert.deepEqual(annotations, { name: "Research", tags: ["work", "review"], revision: 1 });
  await assert.rejects(f.cli("session", "annotations", f.session.nativeSessionId, "--revision", "0", "--name", "Old"), /Annotations changed/);
  assert.match(await f.cli("session", "annotations", f.session.nativeSessionId), /Research/);
  await f.cli("session", "star", f.session.nativeSessionId);
  await f.cli("session", "star", f.session.nativeSessionId, "--off");
  await f.cli("machine", "star", f.machineId, "/fixture");
  assert.equal(JSON.parse(await f.cli("session", "stars", "--json")).revision, 0);
  assert.match(await f.cli("machine", "stars"), /Project favorites/);
  const safe = await f.cli("session", "receipt", receipt.commandId, "--json");
  assert.doesNotMatch(safe, /PRIVATE|pendingCommand|fingerprint/);
  const before = f.commands.length;
  for (const args of [
    ["history", f.session.nativeSessionId, "--after", "1", "--tail"],
    ["history", f.session.nativeSessionId, "--limit", "501"],
    ["search", f.session.nativeSessionId, "x", "--limit", "101"],
    ["annotations", f.session.nativeSessionId, "--name", "No revision"],
    ["annotations", f.session.nativeSessionId, "--revision", "1", "--tags", "same,SAME"],
    ["respond", f.session.nativeSessionId, f.requestId, "--fingerprint", f.fingerprint, "--response", '{"action":"allow_forever"}'],
  ]) await assert.rejects(f.cli("session", ...args));
  assert.equal(f.commands.length, before);
});

test("image prompts validate bounded local PNG/JPEG data before one-shot SDK delivery", async context => {
  const f = await fixture(context);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=";
  const image = join(f.home, "test.png"), invalid = join(f.home, "invalid.png"), large = join(f.home, "large.png");
  await writeFile(image, Buffer.from(png, "base64")); await writeFile(invalid, "not an image");
  await writeFile(large, Buffer.alloc(MAX_IMAGE_BYTES + 1));
  assert.match(await f.cli("session", "send-images", "--help"), /--image[\s\S]*--mode/);
  assert.equal(JSON.parse(await f.cli("session", "send-images", f.session.nativeSessionId, "", "--image", image, "--mode", "enqueue", "--json")).status, "accepted");
  const query = f.commands.at(-1); assert.ok(query?.kind === "prompt");
  assert.equal(query.text, ""); assert.equal(query.mode, "enqueue");
  assert.deepEqual(query.attachments, [{ mimeType: "image/png", data: png, name: "test.png" }]);
  assert.match(await f.cli("session", "send-images", f.session.nativeSessionId, "Explain", "--image", ...Array(10).fill(image)), /Delivery[\s\S]*accepted/);
  const codex: Session = { ...f.session, adapter: "codex", id: `${f.machineId}:codex:${f.session.nativeSessionId}` };
  f.sessions.push(codex);
  await f.cli("session", "send-images", codex.id, "", "--image", ...Array(17).fill(image));
  const batch = f.commands.at(-1);
  assert.ok(batch?.kind === "prompt" && batch.attachments?.length === 17);
  assert.equal(batch.attachments[16]?.data, png);
  for (const text of ["", "/tmp/example.png compare with @src/app.ts"]) {
    await f.cli("session", "send-images", codex.id, text, "--image", image, "--mode", "enqueue");
    const sent = f.commands.at(-1);
    assert.ok(sent?.kind === "prompt");
    assert.equal(sent.sessionId, codex.id);
    assert.equal(sent.text, text);
    assert.equal(sent.mode, "enqueue");
    assert.deepEqual(sent.attachments, query.attachments);
  }
  await assert.rejects(f.cli("session", "send-images", codex.id, "/model /tmp/example", "--image", image), /only to prompts/);
  f.sessions.pop();
  const count = f.commands.length;
  const invalidCases: [string, string[]][] = [["/help", [image]], ["hi", [invalid]], ["hi", [large]],
    ["hi", Array(11).fill(image)]];
  for (const [text, files] of invalidCases) {
    await assert.rejects(f.cli("session", "send-images", f.session.nativeSessionId, text, "--image", ...files));
  }
  f.session.capabilities.input!.images = false;
  await assert.rejects(f.cli("session", "send-images", f.session.nativeSessionId, "hi", "--image", image), /advertise/);
  assert.equal(f.commands.length, count);
});

test("Teams control uses exact session generation, selected account and connection revision", async context => {
  const f = await fixture(context);
  assert.match(await f.cli("conn", "teams", "--help"), /status[\s\S]*accounts[\s\S]*connect[\s\S]*disconnect/);
  assert.equal(JSON.parse(await f.cli("conn", "teams", "accounts", "--json")).accounts[0].id, f.accountId);
  const result = JSON.parse(await f.cli("conn", "teams", "connect", f.session.nativeSessionId, "--account", f.accountId, "--json"));
  assert.equal(result.status, "connecting"); assert.equal(result.generation, f.session.generation); assert.equal(result.accountId, f.accountId);
  assert.match(await f.cli("conn", "teams", "status", "--account", f.accountId), /connecting/);
  assert.match(await f.cli("conn", "teams", "disconnect", "--account", f.accountId), /disconnected/);
  await assert.rejects(f.cli("conn", "teams", "disconnect"), /no connected session/);
  await assert.rejects(f.cli("conn", "teams", "connect", f.session.nativeSessionId, "--account", "bad"), /Invalid/);
});

test("ErgaClient rejects cross-bound mutation responses without retrying", async context => {
  const f = await fixture(context);
  let posts = 0;
  context.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    posts++;
    const command = commandSchema.parse(JSON.parse(String(init?.body)));
    return Response.json({ result: { commandId: randomUUID(), sessionId: command.sessionId, generation: command.generation, status: "accepted" } });
  });
  await assert.rejects(f.client.interrupt(f.session), /binding mismatch.*unconfirmed/);
  assert.equal(posts, 1);
  context.mock.method(globalThis, "fetch", async () => { posts++; throw new TypeError("fetch failed"); });
  await assert.rejects(f.client.interrupt(f.session), /unconfirmed; no automatic retry.*Request ID/);
  assert.equal(posts, 2);
});
