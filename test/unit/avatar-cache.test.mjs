import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { AvatarCache } from "../../web/src/features/timeline/avatar-cache.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const source = (login = "octocat", session = "one") => `/api/sessions/${session}/avatar?login=${login}`;
const image = (body = png) => new Response(body, { headers: { "content-type": "image/png" } });
const createCache = (request, now) => new AvatarCache(request, now, async () => {});
async function picture(cache, path = source()) {
  const state = cache.read(path);
  await setImmediate();
  assert.equal(state.failed, false);
  assert.match(state.url, /^blob:/);
  return state.url;
}

test("avatar requests coalesce by user across messages and sessions, then return synchronously", async t => {
  const requests = [];
  let release;
  const cache = createCache((url, options) => {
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
  const url = await picture(cache);
  assert.equal(first.url, url);
  assert.equal(cache.read(source("octocat", "three")), first);
  assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()), png);
  const different = cache.read(source("another-user"));
  assert.equal(different.url, undefined);
  assert.equal(first.url, url);
  assert.equal(requests.length, 2);
  release(image());
  assert.notEqual(await picture(cache, source("another-user")), url);
  assert.notEqual(different, first);
});

test("avatar failures and expired pictures retry without a request from every message", async t => {
  let now = 0, calls = 0;
  const cache = createCache(async () => ++calls === 1 ? new Response(null, { status: 502 }) : image(), () => now);
  t.after(() => cache.clear());
  const state = cache.read(source());
  await setImmediate();
  assert.equal(state.failed, true);
  assert.equal(cache.read(source()), state);
  assert.equal(calls, 1);
  now += 30000;
  const url = await picture(cache);
  assert.equal(calls, 2);
  assert.equal(cache.read(source("Octocat", "two")).url, url);
  now += 60 * 60 * 1000;
  assert.equal(cache.read(source()).url, url);
  assert.notEqual(await picture(cache), url);
  assert.equal(calls, 3);
  await assert.rejects(fetch(url));
});

test("sign-out revokes pictures, aborts shared reads and prevents late results from filling a new cache", async t => {
  const requests = [];
  const cache = createCache((url, { signal }) => new Promise(resolve => { requests.push({ url, signal, resolve }); }));
  t.after(() => cache.clear());
  const first = cache.read(source());
  requests[0].resolve(image());
  const url = await picture(cache);
  const pending = cache.read(source("another-user"));
  cache.clear();
  assert.equal(requests[1].signal.aborted, true);
  await assert.rejects(fetch(url));
  const next = cache.read(source("another-user"));
  assert.notEqual(next, pending);
  requests[2].resolve(image());
  const current = await picture(cache, source("another-user"));
  requests[1].resolve(image());
  await setImmediate();
  assert.equal(first.url, undefined);
  assert.equal(pending.url, undefined);
  assert.equal(cache.read(source("another-user")).url, current);
});

test("avatar caching bounds retained entries, bytes and individual downloads", async t => {
  const cache = createCache(async () => image());
  const large = createCache(async () => image(new Uint8Array(512 * 1024)));
  const oversized = createCache(async () => image(new Uint8Array(512 * 1024 + 1)));
  t.after(() => { cache.clear(); large.clear(); oversized.clear(); });
  const oldest = await picture(cache, source("user-0"));
  for (let index = 1; index <= 64; index++) await picture(cache, source(`user-${index}`));
  await assert.rejects(fetch(oldest));
  const heavy = await picture(large, source("user-0"));
  for (let index = 1; index <= 8; index++) await picture(large, source(`user-${index}`));
  await assert.rejects(fetch(heavy));
  const invalid = oversized.read(source());
  await setImmediate();
  assert.equal(invalid.failed, true);
  assert.equal(invalid.url, undefined);
  assert.throws(() => cache.read("https://github.com/octocat.png"), /Invalid avatar source/);
  assert.throws(() => cache.read(`${source()}&url=https://elsewhere.invalid`), /Invalid avatar source/);
});

test("expired avatars stay visible through coalesced refresh failures and update together on recovery", async t => {
  let now = 0, release;
  const requests = [];
  const cache = createCache(url => {
    requests.push(url);
    return new Promise(resolve => { release = resolve; });
  }, () => now);
  t.after(() => cache.clear());
  const state = cache.read(source());
  release(image());
  const previous = await picture(cache);
  now += 60 * 60 * 1000;
  assert.equal(cache.read(source("Octocat", "two")), state);
  assert.equal(state.url, previous);
  assert.equal(cache.read(source("octocat", "three")), state);
  assert.equal(requests.length, 2);
  release(new Response(null, { status: 502 }));
  await setImmediate();
  assert.equal(state.failed, true);
  assert.equal(state.url, previous);
  assert.equal((await fetch(previous)).ok, true);
  cache.read(source());
  assert.equal(requests.length, 2);
  now += 30000;
  assert.equal(cache.read(source()), state);
  release(image());
  assert.notEqual(await picture(cache), previous);
  assert.equal(requests.length, 3);
  await assert.rejects(fetch(previous));
});

test("avatars are decoded once before publication and cannot publish after sign-out", async t => {
  const decodes = [];
  const cache = new AvatarCache(async () => image(), undefined,
    (url, signal) => new Promise(resolve => { decodes.push({ url, signal, resolve }); }));
  t.after(() => cache.clear());
  const state = cache.read(source());
  await setImmediate();
  assert.equal(cache.read(source("Octocat", "two")), state);
  assert.equal(decodes.length, 1);
  assert.equal(state.url, undefined);
  cache.clear();
  assert.equal(decodes[0].signal.aborted, true);
  decodes[0].resolve();
  await setImmediate();
  assert.equal(state.url, undefined);
  await assert.rejects(fetch(decodes[0].url));
  const next = cache.read(source());
  await setImmediate();
  decodes[1].resolve();
  assert.equal(await picture(cache), decodes[1].url);
  assert.notEqual(next, state);
});

test("invalid image decoding keeps the shared fallback and revokes the unpublished blob", async t => {
  let decoded, calls = 0;
  const cache = new AvatarCache(async () => { calls++; return image(); }, undefined, async url => {
    decoded = url;
    throw new Error("Invalid image");
  });
  t.after(() => cache.clear());
  const state = cache.read(source());
  await setImmediate();
  assert.equal(state.failed, true);
  assert.equal(state.url, undefined);
  assert.equal(cache.read(source("Octocat", "two")), state);
  assert.equal(calls, 1);
  await assert.rejects(fetch(decoded));
});
