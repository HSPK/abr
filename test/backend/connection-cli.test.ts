import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { initialize } from "../../dist/shared/config.js";
import { teamsSendSchema, type TeamsStatus, type TeamsSend, type TeamsHealth } from "../../dist/protocol/teams-protocol.js";
import type { ConnectionDelivery } from "../../dist/protocol/connection-delivery.js";

const execute = promisify(execFile), cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

test("connection CLI checks without sending and sends exact text directly to the pinned Teams connection", async context => {
  const home = await mkdtemp(join(process.cwd(), ".erga-connection-cli-")), config = await initialize(home);
  const connection: TeamsStatus = { status: "connected", revision: randomUUID(), sequence: 1, serverHost: "fixture-server",
    sessionId: "machine:extension:one", generation: "one", busy: false };
  let health: TeamsHealth = { status: "reachable", accountMatches: true }, outcome: ConnectionDelivery["status"] = "sent";
  let changeTarget = false, httpError = false, wrongReceipt = false;
  const messages: TeamsSend[] = [], paths: string[] = [], credentials: string[] = [];
  const otherToken = "c".repeat(64);
  const server = createServer((request, response) => {
    void (async () => {
      credentials.push(request.headers.authorization ?? "");
      paths.push(request.url ?? "");
      response.setHeader("content-type", "application/json");
      if (![config.server.token, otherToken].some(token => request.headers.authorization === `Bearer ${token}`)) {
        response.writeHead(401).end(JSON.stringify({ error: "Unauthorized" })); return;
      }
      const url = new URL(request.url!, "http://localhost");
      if (request.method === "GET" && url.pathname === "/api/teams/check") {
        response.end(JSON.stringify({ connector: "teams", connection, service: health, accounts: {
          status: "user", accounts: [{ name: "person@example.com", type: "user", current: true },
            { id: "d".repeat(64), name: "selected@example.com", type: "user", current: false }],
        } })); return;
      }
      if (request.method === "GET" && url.pathname === "/api/teams") {
        response.end(JSON.stringify(connection));
        if (changeTarget) { connection.revision = randomUUID(); changeTarget = false; }
        return;
      }
      if (request.method === "POST" && request.url === "/api/teams/send") {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const query = teamsSendSchema.parse(JSON.parse(body));
        messages.push(query);
        if (query.expectedRevision !== connection.revision) {
          response.writeHead(409).end(JSON.stringify({ error: "Teams target changed; nothing was sent" })); return;
        }
        if (httpError) { response.writeHead(500).end(JSON.stringify({ error: "Synthetic failure" })); return; }
        response.end(JSON.stringify({ id: wrongReceipt ? randomUUID() : query.id, connector: "teams", target: query.sessionId,
          connectionRevision: query.expectedRevision, createdAt: new Date().toISOString(), status: outcome,
          ...(outcome === "sent" ? {} : { error: "No automatic retry" }) })); return;
      }
      response.writeHead(404).end(JSON.stringify({ error: "Unexpected fixture route" }));
    })().catch(error => response.writeHead(500).end(JSON.stringify({ error: String(error) })));
  });
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  config.server.port = address.port;
  await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const tokenPath = join(home, "token"); await writeFile(tokenPath, otherToken, { mode: 0o600 });
  const cli = async (...args: string[]) => (await execute(process.execPath, [cliPath, ...args], {
    env: { ...process.env, ABR_HOME: home, ABR_SERVER_TOKEN: config.server.token }, timeout: 5000,
  })).stdout;
  assert.equal(JSON.parse(await cli("conn", "teams", "check", "--json")).connection.status, "connected");
  assert.deepEqual(paths, ["/api/teams/check"]); assert.equal(messages.length, 0);
  assert.match(await cli("conn", "--server", `http://127.0.0.1:${address.port}`, "teams", "check"), /Connection\s+connected/);
  await cli("conn", "teams", "check", "--token-file", tokenPath);
  assert.equal(credentials.at(-1), `Bearer ${otherToken}`);
  connection.accountId = "d".repeat(64);
  const selectedCheck = await cli("conn", "teams", "check");
  assert.match(selectedCheck, /Account\s+selected@example.com \(user\)/);
  assert.doesNotMatch(selectedCheck, /person@example.com/);
  assert.match(await cli("conn", "teams", "check", "--account", connection.accountId), /Account\s+selected@example.com/);
  assert.equal(paths.at(-1), `/api/teams/check?accountId=${connection.accountId}`);
  const text = "/help\nThis is a Teams message, not a Copilot prompt.";
  const receipt = JSON.parse(await cli("conn", "teams", "send", text, "--account", connection.accountId, "--json"));
  assert.equal(receipt.status, "sent");
  assert.equal(messages[0]?.text, text);
  assert.equal(messages[0]?.sessionId, connection.sessionId);
  assert.equal(messages[0]?.generation, connection.generation);
  assert.equal(messages[0]?.expectedRevision, connection.revision);
  assert.equal(messages[0]?.accountId, connection.accountId);
  assert.ok(messages[0]?.id);
  assert.match(await cli("conn", "teams", "send", "Hello Teams"), /Teams delivery\n\s+Status\s+sent/);
  assert.equal(messages.length, 2);
  const before = paths.length;
  await assert.rejects(cli("conn", "teams", "send", " "), /1 and 8,192/);
  await assert.rejects(cli("conn", "teams", "send", "x".repeat(8193)), /1 and 8,192/);
  assert.equal(paths.length, before);
  connection.status = "disconnected";
  await assert.rejects(cli("conn", "teams", "check", "--json"), error => {
    assert.ok(error && typeof error === "object" && "stdout" in error && "code" in error);
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(String(error.stdout)).connection.status, "disconnected");
    return true;
  });
  await assert.rejects(cli("conn", "teams", "send", "No target"), /Teams is not connected/);
  assert.equal(messages.length, 2);
  connection.status = "connected";
  health = { status: "unavailable", error: "Synthetic health failure" };
  await assert.rejects(cli("conn", "teams", "check"), error => {
    assert.ok(error && typeof error === "object" && "stdout" in error);
    assert.match(String(error.stdout), /Synthetic health failure/); return true;
  });
  health = { status: "reachable", accountMatches: false };
  await assert.rejects(cli("conn", "teams", "check"), error => {
    assert.ok(error && typeof error === "object" && "stdout" in error);
    assert.match(String(error.stdout), /Account mismatch/); return true;
  });
  changeTarget = true;
  await assert.rejects(cli("conn", "teams", "send", "Stale target"), /Teams target changed/);
  for (const status of ["rejected", "delivery_unknown"] as const) {
    outcome = status;
    await assert.rejects(cli("conn", "teams", "send", "Never retry", "--json"), error => {
      assert.ok(error && typeof error === "object" && "stdout" in error && "code" in error);
      assert.equal(error.code, 1); assert.equal(JSON.parse(String(error.stdout)).status, status); return true;
    });
  }
  httpError = true;
  await assert.rejects(cli("conn", "teams", "send", "HTTP failure"), /delivery unconfirmed; no automatic retry/);
  httpError = false; wrongReceipt = true; outcome = "sent";
  await assert.rejects(cli("conn", "teams", "send", "Bad receipt"), /does not match/);
  assert.equal(messages.length, 7);
  assert.ok(paths.every(path => ["/api/teams", "/api/teams/check", "/api/teams/send"].includes(new URL(path, "http://localhost").pathname)));
});

test("connection command groups expose explicit Teams operations and reject local daemon connections", async () => {
  const cli = async (...args: string[]) => (await execute(process.execPath, [cliPath, ...args], { timeout: 5000 })).stdout;
  assert.match(await cli("--help"), /conn.*External connections/);
  assert.match(await cli("conn", "--help"), /teams.*Teams connection/);
  assert.match(await cli("conn", "teams", "--help"), /check.*Check Teams connection/);
  assert.match(await cli("conn", "teams", "send", "--help"), /<message>/);
  await assert.rejects(cli("conn"), /Usage: erga conn/);
  await assert.rejects(cli("conn", "teams"), /Usage: erga conn teams/);
  await assert.rejects(cli("conn", "teams", "send"), /missing required argument/);
  await assert.rejects(cli("conn", "--local", "teams", "check"), /unknown option/);
});
