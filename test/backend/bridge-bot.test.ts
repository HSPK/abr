import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { Server } from "node:http";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { App } from "@microsoft/teams.apps";
import { createBridgeBot } from "../../dist/teams/bridge-bot.js";
import type { BridgeEvent, BridgeRoute } from "../../dist/teams/bridge-config.js";

const tenant = "10000000-0000-4000-8000-000000000001", appId = "20000000-0000-4000-8000-000000000002";
const ownerOid = "30000000-0000-4000-8000-000000000003", serviceUrl = "https://smba.trafficmanager.net/amer/";
const route: BridgeRoute = {
  id: "group", chatId: "19:group@thread.v2", kind: "groupChat", trigger: "mention", mode: "bot",
  tenant, ownerOid, senders: [ownerOid], sessionId: "session", generation: "gen",
};
const recipient = { id: `28:${appId}` };
const mention = { type: "mention", mentioned: recipient, text: "<at>erga</at>" };
const message = {
  type: "message", channelId: "msteams", serviceUrl, recipient, id: "activity-1", timestamp: "2026-05-01T12:00:00.437Z",
  conversation: { id: route.chatId, conversationType: route.kind, tenantId: tenant },
  from: { id: "29:owner", aadObjectId: ownerOid }, channelData: { tenant: { id: tenant } },
  entities: [mention], text: "<at>erga</at> hello",
};

// Stub only the SDK's remote key lookup. The real SDK validates the signature, audience, issuer and service URL.
const { JwksClient } = createRequire(import.meta.resolve("@microsoft/teams.apps"))("jwks-rsa");
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
function authorization(url: string, audience: string) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", kid: "fixture" });
  const payload = encode({ iss: "https://api.botframework.com", aud: audience, serviceurl: url,
    exp: Math.floor(Date.now() / 1000) + 600 });
  const data = `${header}.${payload}`;
  return `Bearer ${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
}

async function fixture(t: TestContext, routes: BridgeRoute[] = [route]) {
  const events: BridgeEvent[] = [], removed: string[] = [];
  const secretEnv = "ERGA_TEST_BRIDGE_BOT_SECRET";
  for (const [name, value] of [[secretEnv, "fixture-only"], ["DANGEROUSLY_ALLOW_UNAUTHENTICATED_REQUESTS", "true"]] as const) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  t.mock.method(JwksClient.prototype, "getKeys", async () => [
    { ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256", use: "sig" },
  ]);
  const listen = t.mock.method(Server.prototype, "listen");
  const init = t.mock.method(App.prototype, "initialize");
  const ingest = t.mock.fn(async (event: BridgeEvent, _serviceUrl: string) => { events.push(event); });
  const bot = createBridgeBot({ appId, tenant, secretEnv, port: 0 }, routes, ingest, id => removed.push(id));
  t.after(() => bot.close());
  await bot.start();
  const address = (listen.mock.calls[0]!.this as Server).address();
  assert.ok(address && typeof address !== "string");
  assert.equal(address.address, "127.0.0.1");
  const app = init.mock.calls[0]!.this as App;
  t.mock.method(app.tokenProvider, "getAppToken", async () => null);
  const sends: { url: string; activity: unknown; signal: AbortSignal }[] = [];
  app.api.http.use({ request({ config }) {
    config.adapter = async request => {
      const activity = JSON.parse(request.data);
      sends.push({ url: request.url!, activity, signal: request.signal as AbortSignal });
      if (activity.text === "fail") throw new Error("synthetic network failure");
      const data = activity.text === "missing-id" ? {} : { id: activity.text === "blank-id" ? " " : "synthetic" };
      return { config: request, data, headers: {}, status: 200, statusText: "OK" };
    };
    return config;
  } });
  const url = `http://127.0.0.1:${address.port}/api/messages`;
  async function receive(changes: Record<string, unknown> = {}, status = 200, audience = appId) {
    const body = { ...message, ...changes };
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json", authorization: authorization(body.serviceUrl, audience) },
      body: JSON.stringify(body),
    });
    await response.text();
    assert.equal(response.status, status);
  }
  const post = (id = route.id) => bot.send(id, "answer", new AbortController().signal);
  return { bot, receive, post, sends, events, removed, url, ingest };
}

test("Teams callback requires SDK authentication even in development and fails closed without a secret", async t => {
  const { events, url, receive } = await fixture(t);
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(message) });
  assert.equal(response.status, 401);
  await receive({}, 401, tenant);
  const mismatch = await fetch(url, { method: "POST", headers: {
    "Content-Type": "application/json", authorization: authorization("https://smba.trafficmanager.net/emea/", appId),
  }, body: JSON.stringify(message) });
  assert.equal(mismatch.status, 401);
  assert.deepEqual(events, []);
  const missing = createBridgeBot({ appId, tenant, secretEnv: "ERGA_TEST_UNSET_BOT_SECRET", port: 0 }, [], async () => {}, () => {});
  await assert.rejects(missing.start(), /ERGA_TEST_UNSET_BOT_SECRET/);
});

test("Teams ignores untrusted, unmentioned, targeted and bot-originated messages without learning a send target", async t => {
  const { receive, events, post, sends } = await fixture(t);
  for (const changes of [
    { type: "messageUpdate" }, { channelId: "other" }, { serviceUrl: "https://example.com/amer/" },
    { channelData: { tenant: { id: appId } } }, { conversation: { ...message.conversation, tenantId: appId } },
    { conversation: { ...message.conversation, id: "other" } }, { conversation: { ...message.conversation, conversationType: "channel" } },
    { from: { id: "29:owner" } }, { from: { id: "29:other", aadObjectId: tenant } },
    { from: { ...message.from, role: "bot" } }, { from: { ...message.from, id: recipient.id } },
    { recipient: { ...recipient, isTargeted: true } }, { entities: [mention, { type: "targetedMessageInfo" }] },
    { entities: [] }, { entities: [{ ...mention, mentioned: { id: "28:another" } }] },
    { text: mention.text }, { text: "x".repeat(8193) },
  ]) await receive(changes);
  assert.deepEqual(events, []);
  await assert.rejects(post(), /trusted/);
  assert.equal(sends.length, 0);
});

test("Teams group mentions authorize only the observed chat; removal revokes it even on stale replay", async t => {
  const { receive, events, post, sends, removed, bot } = await fixture(t);
  await receive();
  assert.deepEqual(events, [{ routeId: route.id, messageId: message.id, occurredAt: message.timestamp, senderOid: ownerOid, text: "hello" }]);
  await assert.rejects(post("other"), /trusted/);
  await assert.rejects(bot.send(route.id, "answer", AbortSignal.abort()), { name: "AbortError" });
  await receive({ type: "conversationUpdate", membersRemoved: [message.from] });
  await post();
  assert.equal(sends[0]!.url, `${serviceUrl}v3/conversations/${route.chatId}/activities`);
  assert.deepEqual(sends[0]!.activity, { type: "message", text: "answer", textFormat: "plain",
    from: { id: appId, role: "bot" }, conversation: { id: route.chatId } });
  assert.equal(sends[0]!.signal.aborted, false);
  await receive({ type: "installationUpdate", action: "remove", timestamp: "2026-05-01T12:01:00Z", from: { id: "29:admin" } });
  assert.equal(sends[0]!.signal.aborted, true);
  await receive();
  await assert.rejects(post(), /trusted/);
  assert.equal(events.length, 1);
  await receive({ timestamp: "2026-05-01T12:03:00Z", id: "later" });
  await assert.rejects(post(), /trusted/);
  assert.deepEqual(removed, [route.id]);
  assert.equal(sends.length, 1);
});

test("Teams returns HTTP 500 on ingest failure and accepts redelivery of the signed activity", async t => {
  const { receive, ingest, events } = await fixture(t);
  ingest.mock.mockImplementationOnce(async () => { throw new Error("queue busy"); });
  await receive({}, 500);
  assert.equal(events.length, 0);
  await receive();
  assert.deepEqual(events.map(event => event.messageId), [message.id]);
});

test("Teams restores only a trusted bot destination and prefers a live observation over inbox replay", async t => {
  const discovery = { ...route, id: "personal", kind: "personal" as const, chatId: "discover" };
  const draft = { ...route, id: "draft", mode: "draft" as const };
  const { bot, receive, post, sends, ingest } = await fixture(t, [route, discovery, draft]);
  for (const id of ["unknown", discovery.id, draft.id]) {
    bot.restore(id, serviceUrl);
    assert.equal(bot.ready(id), false);
  }
  bot.restore(route.id, "https://smba.trafficmanager.net.example.com/amer/");
  await assert.rejects(post(), /trusted/);
  bot.restore(route.id, serviceUrl);
  await post();
  assert.equal(sends[0]!.url, `${serviceUrl}v3/conversations/${route.chatId}/activities`);
  const current = "https://smba.trafficmanager.net/emea/";
  await receive({ serviceUrl: current });
  assert.equal(ingest.mock.calls[0]!.arguments[1], current);
  bot.restore(route.id, serviceUrl);
  await post();
  assert.equal(sends[1]!.url, `${current}v3/conversations/${route.chatId}/activities`);
  await receive({ type: "installationUpdate", action: "remove" });
  bot.restore(route.id, serviceUrl);
  assert.equal(bot.ready(route.id), false);
});

test("Teams requires a nonempty activity ID even on HTTP 200 and never retries uncertain sends", async t => {
  const { bot, receive, sends } = await fixture(t);
  await receive();
  for (const text of ["fail", "missing-id", "blank-id"]) {
    await assert.rejects(bot.send(route.id, text, new AbortController().signal), /Teams bot delivery failed/);
  }
  assert.equal(sends.length, 3);
});

test("personal discovery shows only the owner's authenticated conversation without dispatch or sending", async t => {
  const personal = { ...route, kind: "personal" as const, chatId: "discover", id: "personal" };
  const { receive, events, bot } = await fixture(t, [personal]);
  const conversation = { id: "a:personal", conversationType: "personal" };
  await receive({ conversation, from: { ...message.from, aadObjectId: tenant } });
  assert.equal(bot.discoveredChatId("personal"), undefined);
  await receive({ conversation });
  assert.equal(bot.discoveredChatId("personal"), conversation.id);
  assert.equal(bot.ready("personal"), false);
  assert.deepEqual(events, []);
});

test("Teams accepts ordinary personal and opted-in all-chat text, never Graph drafts", async t => {
  const personal = { ...route, kind: "personal" as const, chatId: "a:personal", id: "personal" };
  const draft = { ...route, mode: "draft" as const, chatId: "19:draft", id: "draft" };
  const { receive, events, post, removed } = await fixture(t, [personal, draft, { ...route, trigger: "all" }]);
  for (const target of [personal, draft, route]) {
    await receive({ entities: [], text: "ordinary text", conversation: { id: target.chatId, conversationType: target.kind } });
  }
  assert.deepEqual(events.map(event => event.routeId), ["personal", "group"]);
  await receive({ type: "conversationUpdate", membersRemoved: [recipient] });
  assert.deepEqual(removed, [route.id]);
  await assert.rejects(post(), /trusted/);
  await post("personal");
  await assert.rejects(post("draft"), /trusted/);
});
