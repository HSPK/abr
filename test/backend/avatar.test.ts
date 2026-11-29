import test from "node:test";
import assert from "node:assert/strict";
import { AvatarError, GitHubAvatars, sessionAvatarLogin } from "../../dist/http/avatar.js";
import { BridgeStore } from "../../dist/storage/store.js";
import { createHttpService } from "../../dist/http/http.js";
import { closeServer, listen } from "../../dist/shared/service.js";
import type { Session } from "../../dist/protocol.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const image = (body: Buffer = png, headers: Record<string, string> = {}) =>
  new Response(Uint8Array.from(body), { headers: { "content-type": "image/png", ...headers } });
const session: Session = {
  id: "avatar-session", nativeSessionId: "native", generation: "g", machineId: "machine", adapter: "extension",
  title: "Avatar fixture", cwd: process.cwd(), activity: "idle", connected: true, updatedAt: new Date().toISOString(),
  capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  user: { login: "octocat", host: "github.com" },
};
const status = (expected: number) => (error: unknown) => error instanceof AvatarError && error.status === expected;

test("avatar login is bound to recorded public GitHub identity, never an arbitrary URL or GHES", () => {
  assert.equal(sessionAvatarLogin(session, "Octocat"), "octocat");
  assert.throws(() => sessionAvatarLogin(undefined, "octocat"), status(404));
  assert.throws(() => sessionAvatarLogin(session, "another-user"), status(409));
  for (const value of [null, "", "../octocat", "https://github.com/octocat", "a".repeat(40), "a?x=1"]) {
    assert.throws(() => sessionAvatarLogin(session, value), status(400));
  }
  for (const user of [{ login: "octocat" }, { login: "octocat", host: "github.example.com" }]) {
    assert.throws(() => sessionAvatarLogin({ ...session, user }, "octocat"), status(403));
  }
});

test("avatar fetch follows only allowed HTTPS hosts without forwarding browser or bridge data", async () => {
  const calls: { url: string; options: RequestInit | undefined }[] = [];
  const avatars = new GitHubAvatars(async (input, options) => {
    calls.push({ url: String(input), options });
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: "https://avatars.githubusercontent.com/u/1?v=4" } });
    return image();
  });
  assert.equal(calls.length, 0, "no startup avatar downloads");
  assert.deepEqual(await avatars.get("Octocat"), { body: png, type: "image/png" });
  assert.deepEqual(await avatars.get("octocat"), { body: png, type: "image/png" });
  assert.equal(calls.length, 2, "successful image cached by normalized login");
  assert.equal(calls[0]?.url, "https://github.com/octocat.png?size=64");
  for (const call of calls) {
    assert.equal(call.options?.redirect, "manual");
    assert.equal(call.options?.credentials, "omit");
    assert.equal(call.options?.referrerPolicy, "no-referrer");
    const headers = new Headers(call.options?.headers);
    const keys: string[] = [];
    headers.forEach((_value, key) => keys.push(key));
    assert.deepEqual(keys, ["accept"]);
    assert.ok(call.options?.signal);
  }
});

test("unsafe or excessive redirects fail closed before the destination is requested", async () => {
  for (const destination of [
    "http://github.com/octocat.png", "https://untrusted.invalid/pixel", "https://avatars.githubusercontent.com.evil.invalid/pixel",
    "https://github.com@evil.invalid/pixel", "https://user:password@github.com/pixel", "https://github.com:8443/pixel",
    "https://127.0.0.1/pixel", "file:///etc/passwd", "https://github.com/pixel#fragment",
  ]) {
    let calls = 0;
    const avatars = new GitHubAvatars(async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location: destination } });
    });
    await assert.rejects(avatars.get("octocat"), status(502), destination);
    assert.equal(calls, 1, destination);
  }
  let redirects = 0;
  const loop = new GitHubAvatars(async () => {
    redirects++;
    return new Response(null, { status: 302, headers: { location: "/loop" } });
  });
  await assert.rejects(loop.get("octocat"), status(502));
  assert.equal(redirects, 4);
});

test("avatar MIME types, magic bytes and both declared and streamed image sizes are bounded", async () => {
  const cases = [
    () => image(png, { "content-type": "image/svg+xml" }),
    () => image(Buffer.from("<html>not an image</html>")),
    () => image(png, { "content-length": String(512 * 1024 + 1) }),
    () => image(png, { "content-length": "invalid" }),
    () => image(Buffer.alloc(512 * 1024 + 1)),
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 500 }),
  ];
  for (let index = 0; index < cases.length; index++) {
    const avatars = new GitHubAvatars(async () => cases[index]!());
    await assert.rejects(avatars.get("octocat"), status(index === 5 ? 404 : 502));
  }
});

test("avatar downloads coalesce, limit concurrent work, and bound cache entries, bytes and lifetime", async () => {
  const pending: (() => void)[] = [];
  let requests = 0;
  const avatars = new GitHubAvatars(async () => {
    requests++;
    await new Promise<void>((resolve) => pending.push(resolve));
    return image();
  });
  const first = avatars.get("octocat");
  const shared = avatars.get("Octocat");
  const rest = Array.from({ length: 7 }, (_, i) => avatars.get(`user-${i}`));
  await assert.rejects(avatars.get("overflow"), status(429));
  assert.equal(requests, 8);
  for (const finish of pending) finish();
  await Promise.all([first, shared, ...rest]);
  let now = 0;
  let cacheRequests = 0;
  const cache = new GitHubAvatars(async () => { cacheRequests++; return image(); }, () => now);
  for (let i = 0; i < 129; i++) await cache.get(`user-${i}`);
  await cache.get("user-128");
  assert.equal(cacheRequests, 129);
  await cache.get("user-0");
  assert.equal(cacheRequests, 130, "least-recently-used entry evicted at 128 entries");
  now = 60 * 60 * 1000;
  await cache.get("user-0");
  assert.equal(cacheRequests, 131);
  let largeRequests = 0;
  const large = Buffer.alloc(512 * 1024);
  png.copy(large);
  const byteCache = new GitHubAvatars(async () => { largeRequests++; return image(large); });
  for (let i = 0; i < 17; i++) await byteCache.get(`large-${i}`);
  await byteCache.get("large-0");
  assert.equal(largeRequests, 18, "cache holds at most 8 MiB");
  let failures = 0;
  const negative = new GitHubAvatars(async () => { failures++; return new Response(null, { status: 404 }); }, () => now);
  await assert.rejects(negative.get("missing"), status(404));
  await assert.rejects(negative.get("missing"), status(404));
  assert.equal(failures, 1);
  now += 30000;
  await assert.rejects(negative.get("missing"), status(404));
  assert.equal(failures, 2);
});

test("avatar fetch timeout aborts without exposing upstream error details", async () => {
  const avatars = new GitHubAvatars(async (_input, options) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(new Error("private network error")), { once: true });
  }));
  await assert.rejects(avatars.get("octocat"), (error) => status(504)(error) && !String(error).includes("private network"));
});

test("HTTP avatar route requires auth and recorded identity, supports cookies, and rechecks binding after fetch", async (context) => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  let finish: (() => void) | undefined;
  const mock = context.mock.method(globalThis, "fetch", async () => {
    fetches++;
    if (fetches === 2) await new Promise<void>((resolve) => { finish = resolve; });
    return image();
  });
  const store = new BridgeStore(":memory:");
  store.putSession(session);
  const token = "c".repeat(64);
  const server = createHttpService({ token, store, name: "avatar-test", web: true, submit: async () => { throw new Error("No commands"); } });
  mock.mock.restore();
  await listen(server, "127.0.0.1", 0);
  context.after(async () => { finish?.(); await closeServer(server); store.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const path = `/api/sessions/${session.id}/avatar?login=octocat`;
  assert.equal(fetches, 0);
  assert.equal((await realFetch(`${base}${path}`)).status, 401);
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await realFetch(`${base}${path}&login=other`, { headers })).status, 400);
  assert.equal((await realFetch(`${base}${path}&url=https://untrusted.invalid`, { headers })).status, 400);
  assert.equal((await realFetch(`${base}${path.replace("octocat", "other")}`, { headers })).status, 409);
  assert.equal(fetches, 0);
  const loggedIn = await realFetch(`${base}/api/auth/login`, { method: "POST", headers: { ...headers, origin: base } });
  assert.equal(loggedIn.status, 200);
  const cookie = loggedIn.headers.get("set-cookie")!.split(";")[0]!;
  const success = await realFetch(`${base}${path}`, { headers: { cookie } });
  assert.equal(success.status, 200);
  assert.equal(success.headers.get("content-type"), "image/png");
  assert.equal(success.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(Buffer.from(await success.arrayBuffer()), png);
  assert.equal((await realFetch(`${base}${path}`, { headers: { cookie, origin: "https://elsewhere.invalid" } })).status, 403);
  assert.equal((await realFetch(`${base}${path}`, { headers: { ...headers, origin: "https://elsewhere.invalid" } })).status, 403);
  store.putSession({ ...session, user: { login: "octocat", host: "enterprise.invalid" } });
  assert.equal((await realFetch(`${base}${path}`, { headers })).status, 403);
  assert.equal(fetches, 1, "cached image cannot bypass session identity authorization");
  store.putSession({ ...session, user: { login: "next-user", host: "github.com" } });
  const inFlight = realFetch(`${base}${path.replace("octocat", "next-user")}`, { headers });
  while (!finish) await new Promise((resolve) => setTimeout(resolve, 5));
  store.putSession(session);
  finish();
  assert.equal((await inFlight).status, 409);
  const asset = await realFetch(`${base}/assets/copilot.svg`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-type"), "image/svg+xml");
  assert.match(asset.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.doesNotMatch(asset.headers.get("content-security-policy") ?? "", /github|https:|data:/);
});
