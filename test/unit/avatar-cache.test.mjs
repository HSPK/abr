import test from "node:test";
import assert from "node:assert/strict";
import { AvatarCache } from "../../web/src/features/timeline/avatar-cache.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const source = (login = "octocat", session = "one") => `/api/sessions/${session}/avatar?login=${login}`;
const image = (body = png) => new Response(body, { headers: { "content-type": "image/png" } });

test("avatar requests coalesce by user across messages and sessions, then return synchronously", async t => {
  const requests = [];
  let release;
  const cache = new AvatarCache((url, options) => {
    requests.push({ url, options });
    return new Promise(resolve => { release = resolve; });
  });
  t.after(() => cache.clear());
  const first = cache.read(source());
  const other = cache.read(source("Octocat", "two"));
  assert.equal(first, other);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, source());
  assert.equal(requests[0].options.credentials, "same-origin");
  assert.equal(requests[0].options.mode, "same-origin");
  assert.equal(requests[0].options.redirect, "error");
  release(image());
  const url = await first;
  assert.equal(cache.read(source()), url);
  assert.equal(cache.read(source("octocat", "three")), url);
  assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()), png);
  const different = cache.read(source("another-user"));
  assert.equal(requests.length, 2);
  release(image());
  assert.notEqual(await different, url);
});

test("avatar failures and expired pictures retry without a request from every message", async t => {
  let now = 0, calls = 0;
  const cache = new AvatarCache(async () => ++calls === 1 ? new Response(null, { status: 502 }) : image(), () => now);
  t.after(() => cache.clear());
  await assert.rejects(cache.read(source()), /unavailable/);
  assert.throws(() => cache.read(source()), /unavailable/);
  assert.equal(calls, 1);
  now += 30000;
  const url = await cache.read(source());
  assert.equal(calls, 2);
  assert.equal(cache.read(source("Octocat", "two")), url);
  now += 60 * 60 * 1000;
  assert.notEqual(await cache.read(source()), url);
  assert.equal(calls, 3);
  await assert.rejects(fetch(url));
});

test("sign-out revokes pictures, aborts shared reads and prevents late results from filling a new cache", async t => {
  const requests = [];
  const cache = new AvatarCache((url, { signal }) => new Promise(resolve => { requests.push({ url, signal, resolve }); }));
  t.after(() => cache.clear());
  const first = cache.read(source());
  requests[0].resolve(image());
  const url = await first;
  const pending = cache.read(source("another-user"));
  cache.clear();
  assert.equal(requests[1].signal.aborted, true);
  await assert.rejects(fetch(url));
  const next = cache.read(source("another-user"));
  assert.notEqual(next, pending);
  requests[2].resolve(image());
  const current = await next;
  const cancelled = assert.rejects(pending, { name: "AbortError" });
  requests[1].resolve(image());
  await cancelled;
  assert.equal(cache.read(source("another-user")), current);
});

test("avatar caching bounds retained entries, bytes and individual downloads", async t => {
  const cache = new AvatarCache(async () => image());
  const large = new AvatarCache(async () => image(new Uint8Array(512 * 1024)));
  const oversized = new AvatarCache(async () => image(new Uint8Array(512 * 1024 + 1)));
  t.after(() => { cache.clear(); large.clear(); oversized.clear(); });
  const oldest = await cache.read(source("user-0"));
  for (let index = 1; index <= 64; index++) await cache.read(source(`user-${index}`));
  await assert.rejects(fetch(oldest));
  const heavy = await large.read(source("user-0"));
  for (let index = 1; index <= 8; index++) await large.read(source(`user-${index}`));
  await assert.rejects(fetch(heavy));
  await assert.rejects(oversized.read(source()), /too large/);
  assert.throws(() => cache.read("https://github.com/octocat.png"), /Invalid avatar source/);
  assert.throws(() => cache.read(`${source()}&url=https://elsewhere.invalid`), /Invalid avatar source/);
});
