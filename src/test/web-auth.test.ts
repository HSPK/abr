import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import WebSocket from "ws";
import { type RunningService } from "../server.js";
import { startHistoryFixtureServer as startServer } from "./history-fixture.js";
import { credentialFingerprint, hashWebSessionSecret, WEB_SESSION_COOKIE } from "../web-auth.js";

function origin(server: Server): string {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function authHeaders(token: string, requestOrigin?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(requestOrigin === undefined ? {} : { origin: requestOrigin }),
  };
}

function cookieFrom(response: Response): { header: string; value: string } {
  const header = response.headers.get("set-cookie") ?? "";
  const match = new RegExp(`^${WEB_SESSION_COOKIE}=([a-f0-9]{64});`).exec(header);
  if (!match?.[1]) throw new Error(`missing ${WEB_SESSION_COOKIE} cookie`);
  return { header, value: match[1] };
}

function cookieHeader(value: string): string {
  return `${WEB_SESSION_COOKIE}=${value}`;
}

async function startIsolated(context: TestContext, token: string): Promise<{ home: string; service: RunningService; base: string }> {
  const home = await mkdtemp(join(tmpdir(), "abr-web-auth-"));
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  context.after(async () => {
    await service.close();
    await rm(home, { recursive: true, force: true });
  });
  return { home, service, base: origin(service.server) };
}

async function login(base: string, token: string, requestOrigin = base): Promise<{ header: string; value: string; expiresAt: string }> {
  const response = await fetch(`${base}/api/auth/login`, { method: "POST", headers: authHeaders(token, requestOrigin) });
  assert.equal(response.status, 200);
  const body = await response.json() as { authenticated: boolean; expiresAt: string };
  assert.equal(body.authenticated, true);
  assert.equal(typeof body.expiresAt, "string");
  return { ...cookieFrom(response), expiresAt: body.expiresAt };
}

function addFixtureSession(service: RunningService, token: string): string {
  const id = `fixture-${randomUUID()}`;
  service.store.putSession({
    id, nativeSessionId: "native", machineId: "machine", generation: "generation",
    title: `token must not leak ${token}`, cwd: "/tmp", adapter: "extension",
    connected: false, activity: "unknown", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: false, interrupt: false, terminal: false },
  });
  return id;
}

function websocketUrl(base: string): string {
  return `${base.replace("http:", "ws:")}/bridge/browser`;
}

async function websocketError(url: string, headers: Record<string, string>): Promise<Error> {
  const socket = new WebSocket(url, { headers });
  const error = await new Promise<Error>((resolve) => socket.once("error", resolve));
  socket.terminate();
  return error;
}

test("login issues a persistent HttpOnly cookie and API JSON redacts the bearer token", async (context) => {
  const token = "a".repeat(64);
  const { service, base } = await startIsolated(context, token);
  const sessionId = addFixtureSession(service, token);
  service.store.addEvent({
    id: randomUUID(), sessionId, generation: "generation", type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: `history ${token}` },
  });
  const httpsOrigin = base.replace("http:", "https:");

  const loginResponse = await fetch(`${base}/api/auth/login`, { method: "POST", headers: authHeaders(token, httpsOrigin) });
  assert.equal(loginResponse.status, 200);
  const bodyText = await loginResponse.text();
  assert.doesNotMatch(bodyText, new RegExp(token));
  const cookie = cookieFrom(loginResponse);
  assert.match(cookie.header, /;\s*HttpOnly\b/);
  assert.match(cookie.header, /;\s*SameSite=Strict\b/);
  assert.match(cookie.header, /;\s*Path=\//);
  assert.match(cookie.header, /;\s*Max-Age=2592000\b/);
  assert.match(cookie.header, /;\s*Secure\b/);
  assert.doesNotMatch(cookie.header, /;\s*Domain=/i);

  const sessions = await fetch(`${base}/api/sessions`, { headers: { cookie: cookieHeader(cookie.value) } });
  assert.equal(sessions.status, 200);
  const sessionsText = await sessions.text();
  assert.doesNotMatch(sessionsText, new RegExp(token));
  assert.match(sessionsText, /\[redacted\]/);
  const history = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/events`, { headers: { cookie: cookieHeader(cookie.value) } });
  assert.equal(history.status, 200);
  const historyText = await history.text();
  assert.doesNotMatch(historyText, new RegExp(token));
  assert.match(historyText, /\[redacted\]/);
});

test("browser sessions persist across server restart", async (context) => {
  const token = "b".repeat(64);
  const home = await mkdtemp(join(tmpdir(), "abr-web-auth-restart-"));
  let service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  let closed = false;
  context.after(async () => {
    if (!closed) await service.close();
    await rm(home, { recursive: true, force: true });
  });
  const cookie = await login(origin(service.server), token);
  await service.close();
  closed = true;

  service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  closed = false;
  const session = await fetch(`${origin(service.server)}/api/auth/session`, { headers: { cookie: cookieHeader(cookie.value) } });
  assert.equal(session.status, 200);
  assert.equal((await session.json() as { authenticated: boolean }).authenticated, true);
});

test("expiration, revocation and token rotation invalidate browser sessions", async (context) => {
  const token = "c".repeat(64);
  const rotated = "d".repeat(64);
  const home = await mkdtemp(join(tmpdir(), "abr-web-auth-invalid-"));
  let service = await startServer({ host: "127.0.0.1", port: 0, token, home });
  let closed = false;
  context.after(async () => {
    if (!closed) await service.close();
    await rm(home, { recursive: true, force: true });
  });
  const base = origin(service.server);
  const expired = await login(base, token);
  service.store.saveBrowserSession(hashWebSessionSecret(expired.value), credentialFingerprint(token), new Date(Date.now() - 1000).toISOString());
  assert.equal((await fetch(`${base}/api/auth/session`, { headers: { cookie: cookieHeader(expired.value) } })).status, 401);

  const revoked = await login(base, token);
  service.store.revokeBrowserSession(hashWebSessionSecret(revoked.value));
  assert.equal((await fetch(`${base}/api/auth/session`, { headers: { cookie: cookieHeader(revoked.value) } })).status, 401);

  const rotatedCookie = await login(base, token);
  await service.close();
  closed = true;
  service = await startServer({ host: "127.0.0.1", port: 0, token: rotated, home });
  closed = false;
  assert.equal((await fetch(`${origin(service.server)}/api/auth/session`, { headers: { cookie: cookieHeader(rotatedCookie.value) } })).status, 401);
});

test("cookie API auth requires same-origin for unsafe requests while bearer auth still works", async (context) => {
  const token = "e".repeat(64);
  const { service, base } = await startIsolated(context, token);
  addFixtureSession(service, token);
  const cookie = await login(base, token);
  const cookieHeaders = { cookie: cookieHeader(cookie.value) };

  assert.equal((await fetch(`${base}/api/sessions`, { headers: cookieHeaders })).status, 200);
  assert.equal((await fetch(`${base}/api/sessions`, { headers: authHeaders(token) })).status, 200);

  const allowedPost = await fetch(`${base}/api/commands`, {
    method: "POST", headers: { ...cookieHeaders, origin: base, "content-type": "application/json" }, body: "{}",
  });
  assert.equal(allowedPost.status, 400);
  assert.equal((await fetch(`${base}/api/commands`, {
    method: "POST", headers: { ...cookieHeaders, "content-type": "application/json" }, body: "{}",
  })).status, 403);
  assert.equal((await fetch(`${base}/api/commands`, {
    method: "POST", headers: { ...cookieHeaders, origin: "http://evil.example", "content-type": "application/json" }, body: "{}",
  })).status, 403);
});

test("cross-origin browser login is rejected", async (context) => {
  const token = "f".repeat(64);
  const { base } = await startIsolated(context, token);
  const response = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: authHeaders(token, "http://evil.example"),
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("set-cookie"), null);
});

test("browser websocket ping/pong requires authenticated same-origin cookie", async (context) => {
  const token = "1".repeat(64);
  const { base } = await startIsolated(context, token);
  const cookie = await login(base, token);
  const url = websocketUrl(base);

  const socket = new WebSocket(url, { headers: { cookie: cookieHeader(cookie.value), origin: base } });
  context.after(() => socket.terminate());
  const ready = once(socket, "message") as Promise<[Buffer]>;
  await once(socket, "open");
  assert.deepEqual(JSON.parse((await ready)[0].toString()), { type: "ready" });
  socket.send(JSON.stringify({ type: "ping", id: "rtt-1" }));
  const [data] = (await once(socket, "message")) as [Buffer];
  assert.deepEqual(JSON.parse(data.toString()), { type: "pong", id: "rtt-1" });

  assert.match((await websocketError(url, { origin: base })).message, /401/);
  assert.match((await websocketError(url, { cookie: cookieHeader(cookie.value), origin: "http://evil.example" })).message, /403/);
  assert.match((await websocketError(url, { cookie: cookieHeader(cookie.value) })).message, /403/);
  assert.match((await websocketError(url, authHeaders(token, base))).message, /401/);
});

test("revoked connected browser websocket closes with 4401 on the next ping", async (context) => {
  const token = "2".repeat(64);
  const { base } = await startIsolated(context, token);
  const cookie = await login(base, token);
  const socket = new WebSocket(websocketUrl(base), { headers: { cookie: cookieHeader(cookie.value), origin: base } });
  context.after(() => socket.terminate());
  await once(socket, "open");

  const logout = await fetch(`${base}/api/auth/logout`, {
    method: "POST",
    headers: { cookie: cookieHeader(cookie.value), origin: base },
  });
  assert.equal(logout.status, 200);
  socket.send(JSON.stringify({ type: "ping", id: "after-logout" }));
  const [code] = (await once(socket, "close")) as [number];
  assert.equal(code, 4401);
});
