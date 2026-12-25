import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { generateVAPIDKeys } from "web-push";
import type { Server } from "node:http";
import WebSocket from "ws";
import type { HistoryFixtureService as RunningService } from "./history-fixture.js";
import { startHistoryFixtureServer as startServer } from "./history-fixture.js";
import { credentialFingerprint, hashWebSessionSecret, WEB_SESSION_COOKIE } from "../../dist/http/web-auth.js";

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

async function startIsolated(context: TestContext, token: string, loginToken?: string): Promise<{ home: string; service: RunningService; base: string }> {
  const home = await mkdtemp(join(tmpdir(), "abr-web-auth-"));
  const loginTokenFile = join(home, "login-token");
  if (loginToken !== undefined) await writeFile(loginTokenFile, `${loginToken}\n`, { mode: 0o600 });
  const service = await startServer({ host: "127.0.0.1", port: 0, token, home, ...(loginToken === undefined ? {} : { loginTokenFile }) });
  context.after(async () => {
    await service.close();
    await rm(home, { recursive: true, force: true });
  });
  return { home, service, base: origin(service.server) };
}

async function login(base: string, token: string, requestOrigin = base): Promise<{ header: string; value: string; expiresAt: string; pageStateScope: string }> {
  const response = await fetch(`${base}/api/auth/login`, { method: "POST", headers: authHeaders(token, requestOrigin) });
  assert.equal(response.status, 200);
  const body = await response.json() as { authenticated: boolean; expiresAt: string; pageStateScope: string };
  assert.equal(body.authenticated, true);
  assert.equal(typeof body.expiresAt, "string");
  assert.match(body.pageStateScope, /^[a-f0-9]{64}$/);
  return { ...cookieFrom(response), expiresAt: body.expiresAt, pageStateScope: body.pageStateScope };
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

test("tab and pinned icons are public image assets before browser authentication", async context => {
  const { base } = await startIsolated(context, "f".repeat(64));
  const response = await fetch(base);
  const html = await response.text();
  assert.match(html, /rel="icon"[^>]+type="image\/png"[^>]+sizes="32x32"/);
  assert.match(html, /rel="mask-icon"/);
  const icons = [...html.matchAll(/<link\b[^>]*rel="(?:icon|mask-icon)"[^>]*href="([^"]+)"/g)].map(match => match[1]!);
  assert.equal(icons.length, 3);
  for (const path of [...icons, "/favicon.ico"]) {
    const icon = await fetch(new URL(path, base));
    assert.equal(icon.status, 200, path);
    assert.equal(icon.headers.get("set-cookie"), null);
    const bytes = Buffer.from(await icon.arrayBuffer());
    if (path.endsWith(".png")) {
      assert.equal(icon.headers.get("content-type"), "image/png");
      assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      assert.equal(bytes.readUInt32BE(16), 32);
      assert.equal(bytes.readUInt32BE(20), 32);
    } else if (path.endsWith(".ico")) {
      assert.equal(icon.headers.get("content-type"), "image/x-icon");
      assert.equal(bytes.readUInt16LE(2), 1);
      assert.equal(bytes.readUInt16LE(4), 3);
      for (let index = 0; index < 3; index++) {
        const offset = bytes.readUInt32LE(6 + index * 16 + 12);
        assert.equal(bytes.toString("ascii", offset + 1, offset + 4), "PNG");
      }
    } else {
      assert.equal(icon.headers.get("content-type"), "image/svg+xml");
      assert.match(bytes.toString(), /stroke="#000"/);
      assert.doesNotMatch(bytes.toString(), /<style|<script|@media/);
    }
  }
  assert.equal((await fetch(`${base}/api/sessions`)).status, 401);
});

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

test("additional login token grants browser cookies but not bearer API or daemon access", async context => {
  const token = "a".repeat(64), loginToken = "BrowserOnly-Token_".repeat(4);
  const { service, base } = await startIsolated(context, token, loginToken);
  const sessionId = addFixtureSession(service, `${token} ${loginToken}`);
  service.store.addEvent({
    id: randomUUID(), sessionId, generation: "generation", type: "assistant.message",
    timestamp: new Date().toISOString(), data: { content: `history ${token} ${loginToken}` },
  });
  const cookie = await login(base, loginToken);
  assert.match(cookie.header, /;\s*HttpOnly\b/);
  assert.match(cookie.header, /;\s*SameSite=Strict\b/);
  const headers = { cookie: cookieHeader(cookie.value), origin: base };
  for (const path of ["/api/sessions", `/api/sessions/${encodeURIComponent(sessionId)}/events`]) {
    const response = await fetch(`${base}${path}`, { headers });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes(token) && !text.includes(loginToken));
    assert.match(text, /\[redacted\]/);
  }
  assert.equal((await fetch(`${base}/api/sessions`, { headers: authHeaders(loginToken) })).status, 401);
  assert.equal((await fetch(`${base}/api/sessions`, { headers: authHeaders(token) })).status, 200);
  await login(base, token);
  for (const [value, requestOrigin, status] of [
    ["wrong-login-token", base, 401], [loginToken, "http://evil.example", 403],
  ] as const) {
    const denied = await fetch(`${base}/api/auth/login`, { method: "POST", headers: authHeaders(value, requestOrigin) });
    assert.equal(denied.status, status);
    assert.equal(denied.headers.get("set-cookie"), null);
  }
  assert.match((await websocketError(`${base.replace("http:", "ws:")}/bridge/daemon`, authHeaders(loginToken))).message, /401/);
  for (const path of ["/bridge/browser", "/bridge/machine-terminal"]) {
    const socket = new WebSocket(`${base.replace("http:", "ws:")}${path}`, { headers });
    context.after(() => socket.terminate());
    await once(socket, "open");
    const closed = once(socket, "close");
    socket.close();
    await closed;
  }
  const logout = await fetch(`${base}/api/auth/logout`, { method: "POST", headers });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${base}/api/auth/session`, { headers })).status, 401);
});

test("additional login cookies survive restart and are revoked when either credential changes or the file is removed from configuration", async context => {
  const token = "b".repeat(64), loginToken = "BrowserOnly-Token_".repeat(4), rotated = "RotatedBrowserToken_".repeat(4);
  const home = await mkdtemp(join(tmpdir(), "abr-login-token-restart-"));
  const loginTokenFile = join(home, "login-token");
  await writeFile(loginTokenFile, loginToken, { mode: 0o600 });
  let service: RunningService | undefined;
  context.after(async () => { await service?.close(); await rm(home, { recursive: true, force: true }); });
  const start = async (serverToken = token, additional = true) => {
    await service?.close();
    service = undefined;
    service = await startServer({ host: "127.0.0.1", port: 0, home, token: serverToken, ...(additional ? { loginTokenFile } : {}) });
    return origin(service.server);
  };
  let base = await start();
  const primary = await login(base, token), extra = await login(base, loginToken);
  const check = (cookie: { value: string }) => fetch(`${base}/api/auth/session`, { headers: { cookie: cookieHeader(cookie.value) } });
  base = await start();
  assert.equal((await check(extra)).status, 200);
  assert.equal((await check(primary)).status, 200);
  await writeFile(loginTokenFile, rotated);
  base = await start();
  assert.equal((await check(extra)).status, 401);
  assert.equal((await check(primary)).status, 200);
  assert.equal((await fetch(`${base}/api/auth/login`, { method: "POST", headers: authHeaders(loginToken, base) })).status, 401);
  const rotatedCookie = await login(base, rotated);
  base = await start("c".repeat(64));
  assert.equal((await check(rotatedCookie)).status, 401);
  assert.equal((await check(primary)).status, 401);
  const finalCookie = await login(base, rotated);
  base = await start("c".repeat(64), false);
  assert.equal((await check(finalCookie)).status, 401);
  assert.equal((await fetch(`${base}/api/auth/login`, { method: "POST", headers: authHeaders(rotated, base) })).status, 401);
});

test("session inventory negotiates compression without exposing credentials or changing authenticated data", async context => {
  const token = "9".repeat(64);
  const { service, base } = await startIsolated(context, token);
  const cookie = await login(base, token);
  for (let index = 0; index < 8; index++) addFixtureSession(service, token);
  let expected: unknown;
  for (const headers of [authHeaders(token), { cookie: cookieHeader(cookie.value) }]) {
    for (const encoding of ["gzip", "gzip;q=0, identity"]) {
      const response = await fetch(`${base}/api/sessions`, { headers: { ...headers, "accept-encoding": encoding } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-encoding"), encoding === "gzip" ? "gzip" : null);
      assert.equal(response.headers.get("vary"), "Accept-Encoding");
      assert.equal(response.headers.get("cache-control"), "no-store");
      const text = await response.text(), data = JSON.parse(text);
      assert.ok(!text.includes(token) && !text.includes(cookie.value));
      assert.match(text, /\[redacted\]/);
      assert.equal(data.sessions.length, 8);
      if (expected) assert.deepEqual(data, expected);
      else expected = data;
      if (encoding === "gzip") assert.ok(Number(response.headers.get("content-length")) < Buffer.byteLength(text) / 2);
    }
  }
  const denied = await fetch(`${base}/api/sessions`, { headers: { "accept-encoding": "gzip" } });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("content-encoding"), null);
  await denied.arrayBuffer();
});

test("text UI assets negotiate compression without changing source bytes or security headers", async context => {
  const { base } = await startIsolated(context, "8".repeat(64));
  for (const path of ["/assets/app.js", "/assets/index.css"]) {
    const expected = await readFile(new URL(`../../dist/web${path}`, import.meta.url));
    let policy: string | null = null;
    for (const encoding of ["gzip", "gzip;q=0, identity"]) {
      const response = await fetch(`${base}${path}`, { headers: { "accept-encoding": encoding } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-encoding"), encoding === "gzip" ? "gzip" : null);
      assert.equal(response.headers.get("vary"), "Accept-Encoding");
      assert.equal(response.headers.get("cache-control"), "public, no-cache");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      if (policy) assert.equal(response.headers.get("content-security-policy"), policy);
      else policy = response.headers.get("content-security-policy");
      assert.ok(policy);
      assert.match(policy, /frame-ancestors 'none'/);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
      if (encoding === "gzip") assert.ok(Number(response.headers.get("content-length")) < expected.length / 2);
    }
  }
  const image = await fetch(`${base}/assets/erga-app-192.png`, { headers: { "accept-encoding": "gzip" } });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-encoding"), null);
  const legacy = await fetch(`${base}/assets/abr-app-192.png`);
  assert.equal(legacy.status, 200);
  assert.deepEqual(await legacy.arrayBuffer(), await image.arrayBuffer());
});

test("Brotli and gzip preserve static assets and inventory while respecting encoding quality", async context => {
  const token = "5".repeat(64), { service, base } = await startIsolated(context, token);
  for (let index = 0; index < 8; index++) addFixtureSession(service, token);
  for (const path of ["/assets/app.js", "/assets/erga.svg", "/api/sessions"]) {
    const initial = await fetch(`${base}${path}`, { headers: { ...authHeaders(token), "accept-encoding": "identity" } });
    const expected = Buffer.from(await initial.arrayBuffer());
    for (const encoding of ["br", "gzip", "br", "gzip"]) {
      const response = await fetch(`${base}${path}`, { headers: { ...authHeaders(token), "accept-encoding": encoding } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-encoding"), encoding, path);
      assert.equal(response.headers.get("vary"), "Accept-Encoding");
      assert.equal(response.headers.get("cache-control"), path === "/api/sessions" ? "no-store" : "public, no-cache");
      assert.equal(response.headers.get("etag"), initial.headers.get("etag"));
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
    }
  }
  for (const [accepted, encoding] of [
    ["br, gzip", "br"], ["gzip;q=0.8, br;q=0.8", "br"], ["br;q=0.2, gzip;q=0.8", "gzip"],
    ["gzip;q=0.2, br;q=0.8", "br"], ["br;q=0, gzip", "gzip"], ["gzip;q=0, br", "br"],
    ["*;q=0.5", "br"], ["br;q=0, *;q=0.5", "gzip"], ["BR; Q=0.8, gzip;q=0.2", "br"],
    ["br;q=0, gzip;q=0", null], ["deflate", null], ["*;q=0", null], ["", null],
    ["br;q=invalid, gzip;q=0", null], ["br;q=1.1", null], ["br;q=0.5, identity;q=1", null],
  ] as const) {
    const response = await fetch(`${base}/api/sessions`, { headers: { ...authHeaders(token), "accept-encoding": accepted } });
    assert.equal(response.headers.get("content-encoding"), encoding, accepted);
    assert.equal((await response.json() as { sessions: unknown[] }).sessions.length, 8);
  }
  for (const path of ["/assets/erga-app-192.png", "/fonts/plex-sans-400.woff2", "/assets/KaTeX_Main-Regular.woff",
    "/assets/KaTeX_Main-Regular.ttf", "/favicon.ico"]) {
    const image = await fetch(`${base}${path}`, { headers: { "accept-encoding": "br, gzip" } });
    assert.equal(image.status, 200, path);
    assert.equal(image.headers.get("content-encoding"), null, path);
    await image.arrayBuffer();
  }
});

test("inventory references reuse only identical redacted rows from an opted-in base", async context => {
  const token = "5".repeat(64), { service, base } = await startIsolated(context, token);
  const first = addFixtureSession(service, token);
  addFixtureSession(service, token);
  const read = async (version = "", compact = true) => {
    const response = await fetch(`${base}/api/sessions${version && `?version=${version}`}`, {
      headers: { ...authHeaders(token), ...(compact && { "X-Abr-Session-Refs": "1" }) },
    });
    const text = await response.text();
    assert.ok(!text.includes(token));
    return JSON.parse(text);
  };
  const before = await read();
  service.store.putSession({ ...service.store.getSession(first)!, generation: "new" });
  addFixtureSession(service, token);
  const delta = await read(before.version);
  assert.equal(delta.baseVersion, before.version);
  assert.equal(delta.sessions.filter(Number.isInteger).length, 1);
  const full = await read(before.version, false);
  assert.equal(delta.version, full.version);
  assert.deepEqual(delta.sessions.map((row: unknown) => typeof row === "number" ? before.sessions[row] : row), full.sessions);
  assert.deepEqual(await read("unknown"), full);
  assert.deepEqual(await read(delta.version), { unchanged: true, version: delta.version });
});

test("session inventory versions hash redacted payloads and skip unchanged authenticated responses", async context => {
  const token = "4".repeat(64), { service, base } = await startIsolated(context, token);
  const sessionId = addFixtureSession(service, token), cookie = await login(base, token);
  const headers = { cookie: cookieHeader(cookie.value), "accept-encoding": "br" };
  const initial = await fetch(`${base}/api/sessions`, { headers });
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get("cache-control"), "no-store");
  assert.equal(initial.headers.get("etag"), null);
  const full = await initial.json() as { version: string; sessions: { id: string }[] } & Record<string, unknown>;
  const { version, ...payload } = full;
  assert.match(version, /^[a-f0-9]{24}$/);
  assert.equal(version, createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24));
  assert.ok(full.sessions.some(session => session.id === sessionId));
  assert.ok(!JSON.stringify(full).includes(token));
  for (const credentials of [headers, authHeaders(token)]) {
    const unchanged = await fetch(`${base}/api/sessions?version=${version}`, { headers: credentials });
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.headers.get("cache-control"), "no-store");
    assert.equal(unchanged.headers.get("etag"), null);
    assert.equal(unchanged.headers.get("content-encoding"), null);
    assert.deepEqual(await unchanged.json(), { unchanged: true, version });
  }
  const mismatch = await fetch(`${base}/api/sessions?version=other`, { headers });
  assert.equal(mismatch.status, 200);
  assert.equal(mismatch.headers.get("cache-control"), "no-store");
  assert.equal(mismatch.headers.get("etag"), null);
  assert.deepEqual(await mismatch.json(), full);
  const added = addFixtureSession(service, token);
  const changed = await fetch(`${base}/api/sessions?version=${version}`, { headers });
  const changedPayload = await changed.json() as typeof full;
  assert.notEqual(changedPayload.version, version);
  assert.ok(changedPayload.sessions.some(session => session.id === added));
  for (const invalid of ["", "a".repeat(65), "not-a-version", "%20"]) {
    const response = await fetch(`${base}/api/sessions?version=${invalid}`, { headers });
    assert.equal(response.status, 400);
    await response.arrayBuffer();
  }
  assert.equal((await fetch(`${base}/api/sessions?version=${version}`)).status, 401);
});

test("public assets support cache validators while HTML, workers and authenticated data remain no-store", async context => {
  const token = "7".repeat(64), { base } = await startIsolated(context, token);
  for (const path of ["/assets/app.js", "/assets/index.css", "/fonts/plex-sans-400.woff2", "/assets/KaTeX_Main-Regular.woff2"]) {
    const initial = await fetch(`${base}${path}`);
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get("cache-control"), "public, no-cache");
    const etag = initial.headers.get("etag");
    assert.match(etag!, /^W\/"[a-f0-9]{64}"$/);
    await initial.arrayBuffer();
    for (const match of [etag!, etag!.slice(2), `"other", ${etag}`, "*"]) {
      const cached = await fetch(`${base}${path}`, { headers: { "if-none-match": match } });
      assert.equal(cached.status, 304, path);
      assert.equal(cached.headers.get("etag"), etag);
      assert.equal(cached.headers.get("x-content-type-options"), "nosniff");
      assert.equal(cached.headers.get("set-cookie"), null);
      assert.equal((await cached.arrayBuffer()).byteLength, 0);
    }
    const stale = await fetch(`${base}${path}`, { headers: { "if-none-match": '"different-build"' } });
    assert.equal(stale.status, 200);
    assert.ok((await stale.arrayBuffer()).byteLength > 0);
  }
  const cookie = await login(base, token);
  for (const path of ["/", "/sw.js", "/api/auth/session", "/api/sessions"]) {
    const response = await fetch(`${base}${path}`, { headers: { cookie: cookieHeader(cookie.value), "if-none-match": "*" } });
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("etag"), null);
    await response.arrayBuffer();
  }
  assert.equal((await fetch(`${base}/api/sessions`, { headers: { "if-none-match": "*" } })).status, 401);
});

test("font assets retain exact source bytes and an explicit GET-only allowlist", async context => {
  const token = "6".repeat(64), { base } = await startIsolated(context, token);
  for (const path of ["/assets/inter-latin-wght-normal.woff2", "/assets/noto-sans-sc-chinese-simplified-400-normal.woff2",
    "/assets/noto-sans-sc-chinese-simplified-500-normal.woff2", "/assets/KaTeX_Main-Regular.woff2",
    "/assets/KaTeX_Main-Regular.woff", "/assets/KaTeX_Main-Regular.ttf"]) {
    const format = path.split(".").at(-1);
    const response = await fetch(`${base}${path}?version=fixture`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), `font/${format}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL(`../../dist/web${path}`, import.meta.url)));
  }
  for (const path of ["/assets/KaTeX_Unknown.woff2", "/assets/KaTeX_Main-Regular.svg",
    "/assets/KaTeX_Main-Regular.woff2/extra", "/assets/not-registered.js"]) {
    const response = await fetch(`${base}${path}`, { headers: authHeaders(token) });
    assert.equal(response.status, 404);
    await response.arrayBuffer();
  }
  const response = await fetch(`${base}/assets/KaTeX_Main-Regular.woff2`, { method: "POST", headers: authHeaders(token) });
  assert.equal(response.status, 404);
  await response.arrayBuffer();
});

test("terminal renderer styles are isolated without relaxing the main application's CSP", async context => {
  const { base } = await startIsolated(context, "n".repeat(64));
  const main = await fetch(base);
  const policy = main.headers.get("content-security-policy")!;
  const nonce = /<meta name="abr-style-nonce" content="([a-zA-Z0-9+/=]+)">/.exec(await main.text())?.[1];
  assert.ok(nonce);
  assert.ok(policy.includes(`style-src 'self' 'nonce-${nonce}';`));
  assert.match(policy, /script-src 'self';/);
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
  const surface = await fetch(`${base}/terminal-surface`);
  assert.equal(surface.status, 200);
  const terminalPolicy = surface.headers.get("content-security-policy")!;
  assert.match(terminalPolicy, /style-src 'self' 'unsafe-inline';/);
  assert.match(terminalPolicy, /script-src 'self';/);
  assert.match(terminalPolicy, /connect-src 'none';/);
  assert.match(terminalPolicy, /frame-ancestors 'self';/);
  assert.doesNotMatch(terminalPolicy, /unsafe-eval/);
  const preview = await fetch(`${base}/file-preview-surface`);
  assert.equal(preview.status, 200);
  const previewPolicy = preview.headers.get("content-security-policy")!;
  assert.match(previewPolicy, /script-src 'none';/);
  assert.match(previewPolicy, /connect-src 'none';/);
  assert.match(previewPolicy, /sandbox allow-same-origin/);
  const interactive = async (origins: string) => {
    const result = await fetch(`${base}/interactive-preview-surface?${new URLSearchParams({ origins })}`);
    assert.equal(result.status, 200);
    return result.headers.get("content-security-policy")!;
  };
  const local = await interactive("");
  assert.match(local, /sandbox allow-scripts;/);
  assert.doesNotMatch(local, /allow-same-origin|unsafe-eval/);
  assert.match(local, /connect-src 'none'/);
  assert.match(await interactive("https://cdn.example.org"), /connect-src https:\/\/cdn.example.org$/);
  for (const origin of ["https://*.example.org", "https://cdn.example.org; frame-src *", "https://cdn.example.org/files"]) {
    assert.equal(await interactive(origin), local);
  }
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
  const restored = await session.json() as { authenticated: boolean; pageStateScope: string };
  assert.equal(restored.authenticated, true);
  assert.equal(restored.pageStateScope, cookie.pageStateScope);
  assert.notEqual(cookie.pageStateScope, cookie.value);
  assert.equal((await fetch(`${origin(service.server)}/api/sessions`, { headers: { cookie: cookieHeader(cookie.pageStateScope) } })).status, 401);
});

test("agent inbox records muted sends once across restarts and pages beyond the push cache", async context => {
  const home = await mkdtemp(join(tmpdir(), "erga-inbox-"));
  const token = "a".repeat(64);
  const start = () => startServer({ host: "127.0.0.1", port: 0, token, home });
  let service = await start();
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const base = origin(service.server);
  const cookie = cookieHeader((await login(base, token)).value);
  const sessionId = addFixtureSession(service, token);
  service.store.putSession({ ...service.store.getSession(sessionId)!, connected: true, activity: "running" });
  const input = { id: randomUUID(), sessionId, generation: "generation", body: `Notify once ${token}` };
  const send = () => fetch(`${base}/api/notifications/agent`, { headers: authHeaders(token), method: "POST", body: JSON.stringify(input) });
  assert.equal((await (await send()).json()).queued, 0);
  assert.equal((await send()).status, 200);
  const saved = await service.store.inbox({ folder: "inbox" });
  assert.equal(saved.items.length, 1);
  assert.ok(!JSON.stringify(saved).includes(token));
  assert.equal((await fetch(`${base}/api/inbox?folder=inbox`)).status, 401);
  assert.equal((await fetch(`${base}/api/inbox`, { method: "PUT", headers: { cookie },
    body: JSON.stringify({ sequence: 1, action: "archive" }) })).status, 403);
  const entry = { ...input, title: "Result", createdAt: new Date().toISOString(), sessionTitle: "Agent" };
  for (let n = 0; n < 26; n++) {
    await Promise.all(Array.from({ length: 40 }, () => service.store.addInbox({ ...entry, id: randomUUID(), body: "Notice" })));
  }
  await service.close();
  service = await start();
  const seen = new Set<number>();
  let before: number | undefined;
  for (;;) {
    const page = await service.store.inbox({ folder: "inbox", before });
    assert.ok(page.items.length <= 40);
    for (const row of page.items) {
      assert.equal(row.sequence, 1041 - seen.size);
      seen.add(row.sequence);
    }
    if (!page.older) break;
    before = page.items.at(-1)!.sequence;
  }
  assert.equal(seen.size, 1041);
  const newer = await service.store.inbox({ folder: "inbox", after: 1 });
  assert.deepEqual([newer.items[0]?.sequence, newer.items.at(-1)?.sequence], [41, 2]);
  assert.equal((await service.store.inbox({ folder: "badge" })).items.length, 0);
});

test("installed subscriptions survive restart, respect session overrides and stop on logout", async context => {
  const home = await mkdtemp(join(tmpdir(), "erga-push-"));
  const token = "c".repeat(64);
  const sent: string[] = [];
  const start = () => startServer({ host: "127.0.0.1", port: 0, token, home,
    pushSender: async (_, payload) => sent.push(payload) });
  let service = await start();
  context.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  let base = origin(service.server);
  const cookie = cookieHeader((await login(base, token)).value);
  const path = "/api/notifications/push";
  const read = () => fetch(base + path, { headers: { cookie } }).then(response => response.json());
  const keys = await read();
  assert.deepEqual(Object.keys(keys), ["publicKey"]);
  const sessionId = "machine:extension:example";
  const register = (requestOrigin: string, endpoint: string) => fetch(base + path, {
    method: "PUT", headers: { cookie, origin: requestOrigin },
    body: JSON.stringify({ preferences: { enabled: false, overrides: [[sessionId, true]] },
      subscription: { endpoint, keys: { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString("base64url") } } }),
  });
  const endpoint = "https://web.push.apple.com/fixture";
  assert.equal((await register("https://other.example", endpoint)).status, 403);
  assert.equal((await register(base, "https://unrelated.example/")).status, 400);
  assert.equal((await register(base, endpoint)).status, 200);
  if (process.platform !== "win32") assert.equal((await stat(join(home, "web-push.json"))).mode & 0o777, 0o600);
  await service.close();
  service = await start();
  base = origin(service.server);
  assert.deepEqual(await read(), keys);
  const publish = async (id: string, response: string) => {
    service.store.putSession({ id, machineId: "machine", nativeSessionId: id.split(":").at(-1)!, generation: "first",
      adapter: "extension", title: "Private session", cwd: "/tmp", connected: true, activity: "idle",
      capabilities: { read: true, prompt: true, interrupt: false, terminal: false }, updatedAt: new Date().toISOString(),
      lastResponse: { id: response, completed: true } });
    await service.store.flush();
  };
  await publish(sessionId, "history");
  await publish("machine:extension:other", "history");
  await publish("machine:extension:other", "muted");
  assert.equal(sent.length, 0);
  await publish(sessionId, "new");
  await publish(sessionId, "new");
  assert.equal(sent.length, 1);
  const url = `${base}${path}?key=${JSON.parse(sent[0]!).key}`;
  const other = cookieHeader((await login(base, token)).value);
  assert.equal((await fetch(url, { headers: { cookie: other } })).status, 404);
  assert.deepEqual(await (await fetch(url, { headers: { cookie } })).json(), { title: "Private session" });
  assert.equal((await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { cookie, origin: base } })).status, 200);
  await publish(sessionId, "after-logout");
  assert.equal(sent.length, 1);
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
  await service.store.saveBrowserSession(hashWebSessionSecret(expired.value), credentialFingerprint(token), new Date(Date.now() - 1000).toISOString());
  assert.equal((await fetch(`${base}/api/auth/session`, { headers: { cookie: cookieHeader(expired.value) } })).status, 401);

  const revoked = await login(base, token);
  await service.store.revokeBrowserSession(hashWebSessionSecret(revoked.value));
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
