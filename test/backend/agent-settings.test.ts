import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { workspaceQuerySchema } from "../../dist/protocol/machine-workspace-protocol.js";
import { SessionLaunchSettingsFile } from "../../dist/sessions/session-launch-settings.js";
import { SessionLauncher } from "../../dist/sessions/session-launcher.js";
import { AgentPreferences } from "../../dist/workspace/agent-settings.js";
import { MachineWorkspace } from "../../dist/workspace/machine-workspace.js";

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "erga-agents-"));
  const previous = process.env;
  process.env = { HOME: home, PATH: home, COPILOT_HOME: home, CLAUDE_CONFIG_DIR: home, CODEX_HOME: home };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const launch = new SessionLaunchSettingsFile(join(home, "erga"));
  return { home, launch, prefs: new AgentPreferences(launch), file: join(home, "settings.json") };
}
const api = { access: "api", baseUrl: "https://example.invalid/v1", model: "fixture-model", protocol: "responses" } as const;
const account = { access: "account", baseUrl: "", model: "", protocol: "responses" } as const;
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));

test("Claude API readiness requires an available default and never moves a saved key during a test", async t => {
  const { home, file, prefs } = await fixture(t);
  const calls: string[] = [];
  const server = createServer((request, response) => {
    calls.push(request.url!);
    if (request.url === "/redirect/v1/models") return response.writeHead(302, { location: "/v1/models" }).end();
    if (request.headers["x-api-key"] !== "fixture-only") return response.writeHead(401).end();
    response.end(JSON.stringify({ data: [{ id: "first" }, { id: "first" }, { id: "second" }, { id: "--flag" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  await writeFile(join(home, "claude"), `#!/bin/sh\necho '{"loggedIn":true,"authMethod":"api_key"}'\n`, { mode: 0o700 });
  const accountState = await prefs.check("claude");
  assert.equal(accountState.launchReady, false);
  const test = { baseUrl, protocol: "anthropic" as const, apiKey: "fixture-only", revision: accountState.revision };
  const models = await prefs.check("claude", test);
  assert.deepEqual(models.models, ["first", "second"]);
  assert.doesNotMatch(JSON.stringify(models), /fixture-only/);
  await assert.rejects(stat(file), { code: "ENOENT" });
  await assert.rejects(prefs.check("claude", { ...test, baseUrl: `${baseUrl}/redirect` }), /Could not list/);
  assert.deepEqual(calls, ["/v1/models", "/redirect/v1/models"]);
  const saved = await prefs.run("claude", { ...test, access: "api", model: "absent" });
  assert.equal((await prefs.check("claude")).launchReady, false);
  await assert.rejects(prefs.check("claude", { baseUrl: `${baseUrl}/other`, revision: saved.revision, protocol: "anthropic" }), /new API key/);
  await prefs.run("claude", { baseUrl, protocol: "anthropic", access: "api", revision: saved.revision, model: "second" });
  assert.equal((await prefs.check("claude")).launchReady, true);
  assert.equal(calls.length, 4);
});

test("Copilot lists machine accounts without opening a session or returning authentication material", async t => {
  const { home, prefs } = await fixture(t);
  await writeFile(join(home, "copilot"), `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--no-auto-login") || process.env.GITHUB_TOKEN) process.exit(1);
process.stdin.on("data", chunk => {
  const {id, method} = JSON.parse(chunk.toString().split("\\r\\n\\r\\n")[1]);
  fs.appendFileSync(process.env.HOME+"/methods", method+"\\n");
  const result = {
    "ping": { protocolVersion: 4 },
    "auth.getStatus": { isAuthenticated: true, login: "Main", host: "https://github.com", statusMessage: "private" },
    "account.getAllUsers": [
      {authInfo: {login:"other", host:"https://git.example", token:"private"}, token:"private", selectionId:"private"},
      {authInfo: {login:"main", host:"github.com"}},
      {authInfo: {login:"main", host:"https://git.example"}},
      {authInfo: {login:"malformed", host:"https://user:pass@invalid.example"}},
      {authInfo: {type:"api-key", apiKey:"private"}}
    ]
  }[method];
  const body = JSON.stringify({jsonrpc:"2.0", id, result});
  process.stdout.write("Content-Length: "+Buffer.byteLength(body)+"\\r\\n\\r\\n"+body);
});
`, { mode: 0o700 });
  process.env.GITHUB_TOKEN = "fixture-only";
  const [settings, other] = await Promise.all([prefs.run("copilot"), prefs.run("copilot")]);
  assert.deepEqual(other, settings);
  assert.equal(settings.signedIn, true);
  assert.deepEqual(settings.accounts, [
    { login: "Main", host: "github.com", active: true },
    { login: "other", host: "git.example", active: false },
    { login: "main", host: "git.example", active: false },
  ]);
  assert.doesNotMatch(JSON.stringify(settings), /private|fixture-only/);
  assert.equal(await readFile(join(home, "methods"), "utf8"), "ping\nauth.getStatus\naccount.getAllUsers\n");
});

test("login terminals use the fixed native commands once, with no inherited API key or shell fallback", async t => {
  const { home } = await fixture(t);
  const workspace = await MachineWorkspace.create(home, new SessionLauncher(join(home, "erga")));
  process.env.OPENAI_API_KEY = "fixture-only";
  try {
    for (const loginAgent of ["copilot", "codex", "claude"] as const) {
      await writeFile(join(home, loginAgent), `#!/bin/sh
printf '%s:%s:%s\\n' "${loginAgent}" "$*" "$OPENAI_API_KEY" >> "$HOME/logins"
read answer
`, { mode: 0o700 });
      const query = { operation: "terminal-open", id: randomUUID(), loginAgent, cols: 80, rows: 20 } as const;
      await workspace.run(query);
      await workspace.run(query);
      await assert.rejects(workspace.run({ ...query, loginAgent: undefined, cwd: home }), /another request/);
    }
    const logins = () => readFile(join(home, "logins"), "utf8").catch(() => "");
    for (let i = 0; i < 100 && (await logins()).trim().split("\n").length < 3; i++) await delay(10);
    assert.deepEqual((await logins()).trim().split("\n").sort(),
      ["claude:auth login:", "codex:login --device-auth:", "copilot:login --device-code:"]);
  } finally { workspace.close(); }
});

test("Copilot native and erga launches use the same qualified model and preserve other providers", async t => {
  const { home, prefs, file, launch } = await fixture(t);
  const catalog = join(home, "providers.json");
  const other = { name: "other" }, model = { provider: "other", id: "existing" };
  await writeFile(file, JSON.stringify({ theme: "dark" }));
  await writeFile(catalog, JSON.stringify({ providers: [other], models: [model] }));
  const initial = await prefs.run("copilot");
  const saved = await prefs.run("copilot", { ...api, revision: initial.revision, apiKey: "fixture-only" });
  assert.equal((await json(file)).model, "erga-api/fixture-model");
  assert.equal((await launch.read()).defaultModel, (await json(file)).model);
  assert.equal((await stat(catalog)).mode & 0o777, 0o600);
  assert.deepEqual(await prefs.run("copilot"), saved);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-only/);
  await assert.rejects(prefs.run("copilot", { ...account, revision: initial.revision }), /changed/);
  const next = await prefs.run("copilot", { ...api, revision: saved.revision, model: "second" });
  assert.deepEqual((await json(catalog)).models, [model, { id: "second", provider: "erga-api" }]);
  assert.equal((await json(catalog)).providers[1].apiKey, "fixture-only");
  await prefs.run("copilot", { ...account, revision: next.revision });
  assert.deepEqual(await json(catalog), { providers: [other], models: [model] });
  assert.deepEqual(await json(file), { theme: "dark" });
  assert.equal((await launch.read()).defaultModel, null);
});

test("Copilot rolls back both native files when the launch revision conflicts", async t => {
  const { home, prefs, launch, file } = await fixture(t);
  await writeFile(file, '{"model":"before"}');
  const { revision } = await prefs.run("copilot");
  t.mock.method(launch, "write", async () => { throw new Error("fixture conflict"); });
  await assert.rejects(prefs.run("copilot", { ...api, revision, apiKey: "fixture-only" }), /Could not/);
  assert.equal(await readFile(file, "utf8"), '{"model":"before"}');
  await assert.rejects(stat(join(home, "providers.json")), { code: "ENOENT" });
});

test("Claude changes require a fresh key or removal for a new endpoint; preserve unrelated env", async t => {
  const { home, prefs, file } = await fixture(t);
  await writeFile(join(home, "claude"), `#!/bin/sh
test "$*" = "auth status --json" || exit 2
echo '{"loggedIn":true,"email":"example@fixture.invalid","orgId":"private","accessToken":"private"}'
`, { mode: 0o700 });
  await writeFile(file, JSON.stringify({ env: { KEEP: "ok", ANTHROPIC_MODEL: "old" } }));
  const current = await prefs.run("claude");
  assert.equal(current.signedIn, true);
  assert.equal((await prefs.check("claude")).launchReady, true);
  assert.deepEqual(current.accounts, [{ login: "example@fixture.invalid", active: true }]);
  assert.doesNotMatch(JSON.stringify(current), /private/);
  const saved = await prefs.run("claude", { ...api, protocol: "bearer", apiKey: "fixture-only", revision: current.revision });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await json(file)).env.ANTHROPIC_AUTH_TOKEN, "fixture-only");
  assert.doesNotMatch(JSON.stringify(await prefs.run("claude")), /fixture-only/);
  const move = { ...api, protocol: "anthropic" as const, baseUrl: "https://other.invalid", revision: saved.revision };
  await assert.rejects(prefs.run("claude", move), /new API key/);
  const next = await prefs.run("claude", { ...move, clearKey: true });
  assert.equal(next.hasKey, false);
  await prefs.run("claude", { ...account, revision: next.revision });
  assert.deepEqual(await json(file), { env: { KEEP: "ok" } });
});

test("settings reject unsafe endpoints, file links and writable config directories", async t => {
  const { home, prefs, file } = await fixture(t);
  const { revision } = await prefs.run("copilot");
  const query = (baseUrl: string) => workspaceQuerySchema.safeParse({
    operation: "agent-settings", agent: "codex", change: { ...api, revision, baseUrl },
  }).success;
  for (const url of ["http://remote.invalid", "https://user:pass@remote.invalid", "https://remote.invalid/?key=x",
    "https://remote.invalid/#secret", "https://remote.invalid/line\nbreak"]) {
    assert.equal(query(url), false);
  }
  assert.equal(query("http://127.0.0.1:5000/v1"), true);
  await writeFile(join(home, "original"), "{}");
  await symlink("original", file);
  await assert.rejects(prefs.run("copilot", { ...api, revision }), /unsupported/);
  const unsafe = join(home, "unsafe");
  await mkdir(unsafe);
  await chmod(unsafe, 0o777);
  process.env.COPILOT_HOME = unsafe;
  await assert.rejects(prefs.run("copilot"), /unsupported/);
});

test("Codex writes only the user layer with native version checks; never returns raw RPC errors", async t => {
  const { home, prefs } = await fixture(t);
  await writeFile(join(home, "codex"), `#!${process.execPath}
const rl = require("node:readline").createInterface({ input: process.stdin });
let config = {}, version = "sha256:" + "a".repeat(64);
rl.on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (!id) return;
  let result = {};
  if (method === "account/read") result.account = { type: "chatgpt", email: "test@fixture.invalid", id: "private" };
  if (method === "config/read") result.layers = [
    { name: { type: "user", file: process.env.CODEX_HOME + "/config.toml" }, version, config }
  ];
  if (method === "config/batchWrite") {
    if (params.expectedVersion !== version || params.edits[0].value === "reject")
      return console.log(JSON.stringify({ id, error: { message: "fixture-only" } }));
    for (const { keyPath, value } of params.edits) {
      if (keyPath === "model_providers.erga-api") config.model_providers = { "erga-api": value };
      else config[keyPath] = value;
    }
    version = "sha256:" + "b".repeat(64);
    result = { status: "ok", version };
  }
  console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o700 });
  const { revision, accounts } = await prefs.run("codex");
  assert.equal((await prefs.check("codex")).launchReady, true);
  assert.deepEqual(accounts, [{ login: "test@fixture.invalid", active: true }]);
  const change = { ...api, revision, apiKey: "fixture-only" };
  const saved = await prefs.run("codex", change);
  assert.equal(saved.hasKey, true);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-only/);
  await assert.rejects(prefs.run("codex", { ...change, revision: saved.revision }), /changed/);
  await assert.rejects(prefs.run("codex", { ...change, model: "reject" }), /^Error: Codex settings unavailable/);
});
