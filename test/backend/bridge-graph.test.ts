import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PublicClientApplication, TokenCache, type DeviceCodeRequest } from "@azure/msal-node";
import { HttpError } from "../../dist/shared/service.js";
import { createBridgeGraph, loginBridgeGraph } from "../../dist/teams/bridge-graph.js";
import { graphSubscriptions } from "../../dist/teams/bridge-graph-subscriptions.js";
import type { BridgeRoute } from "../../dist/teams/bridge-config.js";

const tenant = randomUUID(), ownerOid = randomUUID(), senderOid = randomUUID();
const config = { tenant, ownerOid, clientId: randomUUID(), port: 0, allowSend: false };
const route: BridgeRoute = { id: "draft", mode: "draft", trigger: "mention", kind: "groupChat",
  chatId: "19:group@thread.v2", ownerOid, tenant, senders: [senderOid], sessionId: "session", generation: "generation" };
const group = { id: route.chatId, chatType: "group", tenantId: tenant };
const groupPath = `/v1.0/chats/${encodeURIComponent(route.chatId)}`;
const message = { id: "123", messageType: "message", chatId: route.chatId, createdDateTime: new Date().toISOString(),
  lastEditedDateTime: null, deletedDateTime: null, from: { application: null, device: null,
    user: { id: senderOid, tenantId: null, userIdentityType: "aadUser" } },
  mentions: [{ mentioned: { user: { id: ownerOid } } }],
  body: { contentType: "html", content: "<div><at id=\"0\">Owner</at>&nbsp;&amp; hi<br />there</div>" } };
const localFetch = fetch;

async function fixture(t: TestContext) {
  const home = join("test-results", `bridge-graph-${randomUUID()}`);
  await mkdir(home, { recursive: true, mode: 0o700 });
  t.after(() => rm(home, { recursive: true, force: true }));
  const account = { tenantId: tenant, localAccountId: ownerOid };
  const result = { tenantId: tenant, uniqueId: ownerOid, account, scopes: ["Chat.Read", "ChatMessage.Send"],
    accessToken: "fixture", expiresOn: new Date(Date.now() + 3600000) };
  const auth = { result, accounts: [account], scopes: [] as string[] };
  t.mock.method(PublicClientApplication.prototype, "acquireTokenByDeviceCode", async (request: DeviceCodeRequest) => {
    auth.scopes = request.scopes;
    request.deviceCodeCallback({ message: "device sign-in" } as Parameters<DeviceCodeRequest["deviceCodeCallback"]>[0]);
    return auth.result;
  });
  t.mock.method(TokenCache.prototype, "getAllAccounts", async () => auth.accounts);
  const silent = t.mock.method(PublicClientApplication.prototype, "acquireTokenSilent", async () => auth.result);
  const calls: { url: URL; method: string; body: Record<string, unknown> }[] = [];
  const graph = { group, respond: () => Response.json({ value: [] }) };
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://graph.microsoft.com");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture");
    calls.push({ url, method: init.method!, body: JSON.parse(String(init.body ?? "{}")) });
    if (url.pathname === groupPath && init.method === "GET") return Response.json(graph.group);
    return graph.respond();
  });
  return { home, calls, graph, auth, silent };
}

test("Graph device login and silent refresh require the configured owner and tenant, with no fallback", async t => {
  const { home, auth, calls, silent } = await fixture(t);
  const adapter = createBridgeGraph(config, home, [route], async () => {});
  t.after(() => adapter.close());
  const original = auth.result;
  auth.result = { ...original, tenantId: randomUUID() };
  await assert.rejects(loginBridgeGraph(config, home, () => {}), /tenant and owner/);
  assert.deepEqual(await readdir(home), []);
  auth.result = original;
  let prompt = "";
  await loginBridgeGraph(config, home, message => { prompt = message; });
  assert.equal(prompt, "device sign-in");
  assert.deepEqual(auth.scopes, ["Chat.Read"]);
  const cache = join(home, (await readdir(home))[0]!);
  if (process.platform !== "win32") {
    assert.equal((await stat(cache)).mode & 0o777, 0o600);
    await chmod(cache, 0o644);
    await assert.rejects(adapter.history(route.id, 1), /credentials/);
    await chmod(cache, 0o600);
  }
  auth.accounts = [{ tenantId: tenant, localAccountId: randomUUID() }];
  await assert.rejects(adapter.history(route.id, 1), /credentials/);
  assert.equal(silent.mock.callCount(), 0);
  auth.accounts.push(original.account);
  auth.result = { ...original, account: auth.accounts[0]! };
  await assert.rejects(adapter.history(route.id, 1), /credentials/);
  assert.equal(silent.mock.callCount(), 1);
  assert.equal(calls.length, 0);
});

test("Graph history reads one bounded chronological page for the exact group and accepted identities", async t => {
  const { home, graph, calls } = await fixture(t);
  await loginBridgeGraph(config, home, () => {});
  const adapter = createBridgeGraph(config, home, [route], async () => {});
  t.after(() => adapter.close());
  await adapter.start();
  await assert.rejects(adapter.history(route.id, 51));
  await assert.rejects(adapter.history("other", 5));
  await assert.rejects(adapter.send(route.id, "no", new AbortController().signal), /disabled/);
  assert.equal(calls.length, 0);
  graph.respond = () => Response.json({ value: [
    message, { ...message, chatId: "another-chat" }, { ...message, from: { user: { id: randomUUID() } } },
    { ...message, deletedDateTime: message.createdDateTime }, { ...message, id: "1", from: { user: { id: ownerOid } }, mentions: null },
  ], "@odata.nextLink": "https://example.invalid/" });
  const history = await adapter.history(route.id, 5);
  assert.deepEqual(history.map(item => item.messageId), ["1", "123"]);
  assert.equal(history[1]?.text, "Owner & hi\nthere");
  assert.deepEqual(calls.map(call => call.url.pathname), [groupPath, `${groupPath}/messages`]);
  assert.equal(calls[1]?.url.searchParams.get("$top"), "5");
  graph.respond = () => new Response("x".repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(adapter.history(route.id, 1), /size limit/);
  graph.respond = () => new Response("private details", { status: 403 });
  await assert.rejects(adapter.history(route.id, 1), error => error instanceof HttpError && error.status === 502 &&
    error.message.includes("permissions") && !error.message.includes("private details"));
});

test("Graph sends only explicit text, observes cancellation and never retries failed delivery", async t => {
  const { home, graph, calls, auth } = await fixture(t);
  const enabled = { ...config, allowSend: true };
  await loginBridgeGraph(enabled, home, () => {});
  assert.deepEqual(auth.scopes, ["Chat.Read", "ChatMessage.Send"]);
  const adapter = createBridgeGraph(enabled, home, [route, { ...route, id: "bot", mode: "bot" }], async () => {});
  t.after(() => adapter.close());
  const signal = new AbortController().signal;
  await assert.rejects(adapter.send("bot", "no", signal), /disabled/);
  await assert.rejects(adapter.send(route.id, "no", AbortSignal.abort()));
  assert.equal(calls.length, 0);
  graph.respond = () => new Response("private upstream detail", { status: 503 });
  await assert.rejects(adapter.send(route.id, "hello", signal), /HTTP 503\.$/);
  assert.deepEqual(calls.map(call => call.method), ["GET", "POST"]);
  graph.respond = () => Response.json({ id: "456" }, { status: 201 });
  assert.equal(await adapter.send(route.id, "<b>text</b>", signal), "456");
  assert.deepEqual(calls.map(call => call.method), ["GET", "POST", "GET", "POST"]);
  assert.deepEqual(calls[3]?.body, { body: { contentType: "text", content: "<b>text</b>" } });
});

test("Graph refuses non-group, cross-tenant and mismatched chats before subscribing, reading, hydrating or sending", async t => {
  const { home, graph, calls } = await fixture(t);
  const enabled = { ...config, allowSend: true, notificationUrl: "https://example.invalid/notify" };
  await loginBridgeGraph(enabled, home, () => {});
  for (const mismatch of [{ chatType: "oneOnOne" }, { chatType: "meeting" }, { tenantId: randomUUID() }, { id: "other" }]) {
    graph.group = { ...group, ...mismatch };
    const adapter = createBridgeGraph(enabled, home, [route], async () => {});
    t.after(() => adapter.close());
    await assert.rejects(adapter.start(), /configured group and tenant/);
    assert.equal(adapter.subscribed(route.id), false);
    await assert.rejects(adapter.history(route.id, 1), /configured group and tenant/);
    await assert.rejects(adapter.hydrate(route.id, message.id), /configured group and tenant/);
    await assert.rejects(adapter.send(route.id, "no", new AbortController().signal), /configured group and tenant/);
  }
  assert.ok(calls.every(call => call.method === "GET" && call.url.pathname === groupPath));
});

async function localPort() {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return address.port;
}

test("Graph authenticates the full batch before durable enqueue and performs no callback-time Graph reads", async t => {
  const { home, graph, calls } = await fixture(t);
  await loginBridgeGraph(config, home, () => {});
  const port = await localPort();
  const url = `http://127.0.0.1:${port}/notify`, notificationUrl = "https://example.invalid/notify";
  const queue: string[][] = [];
  let unavailable = false;
  const adapter = createBridgeGraph({ ...config, notificationUrl, port }, home,
    [route, { ...route, mode: "bot", id: "bot" }], async (routeId, messageId) => {
      if (unavailable) throw new Error("Queue unavailable");
      queue.push([routeId, messageId]);
    });
  t.after(() => adapter.close());
  const subscriptionId = randomUUID();
  graph.respond = () => Response.json({ id: subscriptionId, expirationDateTime: calls.at(-1)?.body.expirationDateTime });
  await adapter.start();
  assert.deepEqual(calls.map(call => call.url.pathname), [groupPath, "/v1.0/subscriptions"]);
  const { clientState, resource } = calls[1]!.body;
  assert.equal(resource, `/chats/${route.chatId}/messages?$filter=mentions/any(u: u/mentioned/user/id eq '${ownerOid}')`);
  assert.equal(calls[1]?.body.includeResourceData, false);
  const validation = await localFetch(`${url}?validationToken=A%2BB`, { method: "POST" });
  assert.equal(await validation.text(), "A+B");
  const notice = { tenantId: tenant, subscriptionId, clientState, changeType: "created",
    resource: `chats('${route.chatId}')/messages('123')`, resourceData: { id: "123", body: "not trusted" } };
  const post = (override: object = {}) => localFetch(url, { method: "POST", body: JSON.stringify({ value: [{ ...notice, ...override }] }) });
  for (const override of [{ clientState: "0".repeat(64) }, { resource: "chats/other/messages/123" }, { resourceData: { id: "999" } },
    { subscriptionId: randomUUID() }, { tenantId: randomUUID() }]) {
    assert.equal((await post(override)).status, 403);
  }
  const mixed = await localFetch(url, { method: "POST", body: JSON.stringify({ value: [notice, { ...notice, tenantId: randomUUID() }] }) });
  assert.equal(mixed.status, 403);
  assert.deepEqual(queue, []);
  unavailable = true;
  assert.equal((await post()).status, 503);
  unavailable = false;
  assert.equal((await post()).status, 202);
  assert.equal((await post({ resourceData: undefined, resource: `/chats/${encodeURIComponent(route.chatId)}/messages/456` })).status, 202);
  assert.deepEqual(queue, [[route.id, "123"], [route.id, "456"]]);
  assert.equal(calls.length, 2);
  graph.respond = () => new Response(null, { status: 204 });
  await adapter.close();
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.url.pathname, `/v1.0/subscriptions/${subscriptionId}`);
  await assert.rejects(post());
});

test("Graph worker hydrates only the exact allowed user message with a verified owner mention", async t => {
  const { home, graph, calls } = await fixture(t);
  await loginBridgeGraph(config, home, () => {});
  const adapter = createBridgeGraph(config, home, [route, { ...route, mode: "bot", id: "bot" }], async () => {});
  t.after(() => adapter.close());
  assert.equal(await adapter.hydrate("bot", message.id), undefined);
  assert.equal(await adapter.hydrate(route.id, "../other"), undefined);
  assert.equal(calls.length, 0);
  for (const changed of [{ id: "wrong" }, { mentions: [] }, { from: { user: { id: ownerOid } } },
    { from: { user: { id: randomUUID() } } }, { chatId: "wrong" }]) {
    graph.respond = () => Response.json({ ...message, ...changed });
    assert.equal(await adapter.hydrate(route.id, message.id), undefined);
  }
  graph.respond = () => Response.json(message);
  assert.deepEqual(await adapter.hydrate(route.id, message.id),
    { routeId: route.id, messageId: "123", occurredAt: message.createdDateTime, senderOid, text: "Owner & hi\nthere" });
  assert.deepEqual(calls.slice(-2).map(call => call.url.pathname), [groupPath, `${groupPath}/messages/123`]);
});

test("Graph renews each short lease before expiration and cancels renewal on stop", async t => {
  const calls: string[] = [];
  const subscriptions = graphSubscriptions({ ...config, notificationUrl: "https://example.invalid/notify" }, [route],
    async (path, method, body) => {
      calls.push(`${method} ${path}`);
      if (method === "GET") return group;
      return { id: "lease", ...body };
    }, async () => {});
  t.after(() => subscriptions.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  await subscriptions.start();
  t.mock.timers.tick(40 * 60000);
  await new Promise<void>(resolve => setImmediate(resolve));
  await subscriptions.close();
  t.mock.timers.tick(60 * 60000);
  const verify = `GET /chats/${encodeURIComponent(route.chatId)}`;
  assert.deepEqual(calls, [verify, "POST /subscriptions", verify, "PATCH /subscriptions/lease", "DELETE /subscriptions/lease"]);
});

test("Graph subscription startup limits concurrent registrations and cleans up leases on partial failure", async t => {
  const routes = Array.from({ length: 10 }, (_, i) => ({ ...route, chatId: `chat-${i}` }));
  let current = 0, peak = 0, created = 0, deleted = 0;
  const subscriptions = graphSubscriptions({ ...config, notificationUrl: "https://example.invalid/notify" }, routes,
    async (path, method, body) => {
      if (method === "GET") return { ...group, id: path.split("/").at(-1) };
      if (method === "DELETE") { deleted++; return; }
      peak = Math.max(peak, ++current);
      await Promise.resolve();
      current--;
      if (created === 9) throw new Error("registration failed");
      return { id: `sub-${++created}`, ...body };
    }, async () => {});
  t.after(() => subscriptions.close());
  await assert.rejects(subscriptions.start(), /registration failed/);
  assert.ok(peak <= 4 && peak > 1);
  assert.equal(deleted, created);
});
