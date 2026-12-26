import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { startServer } from "../../dist/server.js";
import { startDaemon } from "../../dist/daemon.js";
import { PreviewSettings } from "../../dist/http/preview-settings.js";
import { previewAddress } from "../../dist/protocol/browser-preview.js";

const port = (server: Server) => {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
};

test("browser addresses are explicit loopback HTTP services", () => {
  assert.equal(previewAddress("5173/app?q=1#here")?.href, "http://localhost:5173/app?q=1#here");
  assert.equal(previewAddress("http://[::1]:8000")?.port, "8000");
  for (const value of ["localhost:0", "65536", "https://localhost", "localhost.test", "127.0.0.1@host", "0.0.0.0:8000"]) {
    assert.equal(previewAddress(value), undefined);
  }
});

test("preview settings pin the HTTPS console and retain explicit edits over deployment defaults", async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-preview-settings-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const origin = "https://console.example.test";
  const settings = await PreviewSettings.load(home);
  assert.deepEqual(settings.resolve("abr.hway.eu.org"), { domain: "hway.eu.org", automatic: true });
  assert.equal(settings.resolve("console.dev.example.co.uk:8443").domain, "example.co.uk");
  assert.equal(settings.resolve("example.com").domain, "example.com");
  assert.equal(settings.resolve("site.github.io").domain, "site.github.io");
  for (const host of ["localhost:7789", "127.0.0.1", "[::1]", "co.uk", "erga-preview-abc.example.org", "host.local"]) {
    assert.equal(settings.resolve(host).domain, "");
  }
  await assert.rejects(settings.save("http://console.example.test", { previous: "", domain: "example.test" }), { status: 403 });
  for (const domain of ["https://example.test", "example.test:123", "example.test/path", "example.test; frame-src *", "*."]) {
    await assert.rejects(settings.save(origin, { previous: "", domain }), { status: 400 });
  }
  await settings.save(origin, { previous: "", domain: "*.Preview.Example.Test" });
  const restored = await PreviewSettings.load(home);
  const saved = restored.resolve("console.example.test");
  assert.deepEqual(saved, { domain: "preview.example.test", automatic: false });
  assert.equal(restored.origin, origin);
  await assert.rejects(restored.save(origin, { previous: "", domain: "example.test" }), { status: 409 });
  await assert.rejects(restored.save("https://another.example.test", { previous: saved.domain, domain: "" }), { status: 403 });
  await restored.save(origin, { previous: saved.domain, domain: "" });
  const disabled = await PreviewSettings.load(home, { origin, domain: "example.test" });
  assert.deepEqual(disabled.resolve("app.example.com"), { domain: "", automatic: false });
  assert.equal(disabled.origin, origin);
  await disabled.save(origin, { previous: "", previousAutomatic: false, domain: null });
  const reset = await PreviewSettings.load(home, { origin: "https://app.example.com", domain: "override.test" });
  assert.deepEqual(reset.resolve("app.example.com"), { domain: "example.com", automatic: true });
});

test("isolated preview streams the owning daemon's HTTP and WebSocket service until revoked", { timeout: 20000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-preview-"));
  const local = createServer(async (req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { location: `http://${req.headers.host}/app` }); res.end(); return; }
    let length = 0;
    for await (const chunk of req) length += chunk.length;
    res.writeHead(200, { "set-cookie": "private=1", "content-type": "application/json" });
    res.end(JSON.stringify({ path: req.url, cookie: req.headers.cookie, auth: req.headers.authorization, length, host: req.headers.host }));
  });
  const echo = new WebSocketServer({ server: local });
  echo.on("connection", socket => socket.on("message", data => socket.send(data)));
  local.listen(0, "127.0.0.1");
  await once(local, "listening");
  const host = "127.0.0.1", token = "preview-fixture".repeat(5), machineId = "preview-machine";
  const origin = "https://app.example.co.uk";
  const server = await startServer({ home, host, port: 0, token });
  const url = `http://${host}:${port(server.server)}`;
  const daemon = await startDaemon({ home, host, port: 0, token, machineId, workspaceRoot: home, upstream: { url, token } });
  t.after(async () => {
    await daemon.close(); await server.close();
    for (const client of echo.clients) client.terminate();
    echo.close(); local.close();
    await rm(home, { recursive: true, force: true });
  });
  const call = (host: string, path: string, headers: Record<string, string> = {}, body?: string, method = body === undefined ? "GET" : "POST") =>
    new Promise<{ status: number; text: string; cookie?: string | undefined; location?: string | undefined }>((resolve, reject) => {
      const req = request(url + path, { method, headers: { ...headers, host } }, res => {
        let text = "";
        res.on("data", chunk => text += chunk);
        res.on("end", () => resolve({ status: res.statusCode!, text, cookie: res.headers["set-cookie"]?.[0]?.split(";")[0], location: res.headers.location }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const app = new URL(origin).host;
  const login = await call(app, "/api/auth/login", { origin, authorization: `Bearer ${token}` }, "");
  assert.ok(login.cookie);
  const auth = { origin, cookie: login.cookie };
  assert.equal((await call(app, "/api/browser/settings")).status, 401);
  assert.equal((await call(app, "/api/browser/settings", { cookie: login.cookie }, "{}", "PUT")).status, 403);
  assert.deepEqual(JSON.parse((await call(app, "/api/browser/settings", auth)).text), { domain: "example.co.uk", automatic: true });
  const target = { machineId, host: "localhost", port: port(local) };
  const issue = () => call(app, "/api/browser", auth, JSON.stringify(target));
  let reply = await issue();
  for (let n = 0; n < 50 && reply.status === 409; n++) { await delay(30); reply = await issue(); }
  assert.equal(reply.status, 200, reply.text);
  const grant = JSON.parse(reply.text);
  assert.match(grant.host, /^erga-preview-[a-f0-9]+\.example\.co\.uk$/);
  assert.match((await call(grant.host, "/.erga/start")).text, /https:\/\/app\.example\.co\.uk/);
  const site = `https://${grant.host}`;
  assert.equal((await call(grant.host, "/api/sessions", auth)).status, 403);
  assert.equal((await call(app, "/api/browser", auth, JSON.stringify({ ...target, host: "example.test" }))).status, 400);
  const activate = () => call(grant.host, "/.erga/authorize", { origin: site }, grant.ticket);
  const opened = await activate();
  assert.equal(opened.status, 204);
  assert.ok(opened.cookie);
  assert.equal((await activate()).status, 403);
  const headers = { origin: site, cookie: opened.cookie, authorization: "not-for-upstream" };
  const result = await call(grant.host, "/api/test?q=2", headers, "a".repeat(300000));
  assert.equal(result.status, 200, result.text);
  assert.equal(result.cookie, undefined);
  assert.deepEqual(JSON.parse(result.text), { path: "/api/test?q=2", length: 300000, host: `localhost:${port(local)}` });
  assert.equal((await call(grant.host, "/redirect", headers)).location, site + "/app");
  const unavailable = await listenThenClose();
  const down = await call(app, "/api/browser", auth, JSON.stringify({ ...target, port: unavailable }));
  const offline = JSON.parse(down.text);
  const offlineOrigin = `https://${offline.host}`;
  const session = await call(offline.host, "/.erga/authorize", { origin: offlineOrigin }, offline.ticket);
  assert.ok(session.cookie);
  const access = { origin: offlineOrigin, cookie: session.cookie };
  assert.equal((await call(offline.host, "/api", access)).status, 502);
  assert.equal((await call(offline.host, "/", { ...access, "sec-fetch-dest": "iframe" })).status, 424);
  const ws = new WebSocket(url.replace("http:", "ws:") + "/hmr", "vite-hmr", { headers: { ...headers, host: grant.host } });
  await once(ws, "open");
  ws.send("update");
  assert.equal(String((await once(ws, "message"))[0]), "update");
  const closed = once(ws, "close");
  await call(app, "/api/browser", auth, JSON.stringify({ close: grant.host }));
  await closed;
  assert.equal((await call(grant.host, "/", headers)).status, 403);
  const change = await call(app, "/api/browser/settings", auth, JSON.stringify({ domain: "another.test", previous: "example.co.uk" }), "PUT");
  assert.equal(change.status, 200);
  assert.equal((await call(offline.host, "/.erga/check", access)).status, 403);
  assert.match(JSON.parse((await issue()).text).host, /\.another\.test$/);
});

async function listenThenClose() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const reserved = port(server);
  await new Promise<void>(resolve => server.close(() => resolve()));
  return reserved;
}
