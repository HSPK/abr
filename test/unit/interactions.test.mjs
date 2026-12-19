import test from "node:test";
import assert from "node:assert/strict";
import { createInteractions } from "../../extensions/copilot/interactions.mjs";
import { InputRejected } from "../../extensions/copilot/input.mjs";

function fixture(options = {}) {
  const calls = [];
  let items = [];
  let reads = 0;
  let changes = 0;
  let result = { success: true };
  const handle = name => async value => {
    calls.push({ name, value });
    if (result instanceof Error) throw result;
    return result;
  };
  const rpc = {
    permissions: {
      pendingRequests: async () => { reads++; return { items }; },
      handlePendingPermissionRequest: handle("permission"),
    },
    ui: {
      handlePendingUserInput: handle("question"),
      handlePendingElicitation: handle("form"),
    },
  };
  const adapter = createInteractions({ session: { rpc }, onChange: () => { changes++; }, ...options });
  return {
    adapter, rpc, calls,
    set items(value) { items = value; }, set result(value) { result = value; },
    get reads() { return reads; }, get changes() { return changes; },
  };
}
const permission = (requestId = "permission", command = "ls") => ({
  requestId, request: { kind: "commands", fullCommandText: command, intention: "Run command", commandIdentifiers: ["shell"], canOfferSessionApproval: true },
});
const question = (requestId = "question", extra = {}, agentId) => ({
  type: "user_input.requested", ...(agentId === undefined ? {} : { agentId }),
  data: { requestId, question: "Choose an option", choices: ["A", "B"], allowFreeform: false, ...extra },
});
const form = (properties = { name: { type: "string" } }, extra = {}, agentId) => ({
  type: "elicitation.requested", ...(agentId === undefined ? {} : { agentId }),
  data: { requestId: "form", message: "Fill this form", requestedSchema: { type: "object", properties }, ...extra },
});
const command = (request, response) => ({
  requestId: request.requestId, requestFingerprint: request.fingerprint, response,
});
const first = async adapter => (await adapter.snapshot()).requests[0];

test("hydrates permissions, revalidates, and sends only approve-once or reject", async () => {
  const f = fixture();
  f.items = [permission()];
  const request = await first(f.adapter);
  assert.equal(request.kind, "permission");
  assert.equal(request.canRespond, true);
  assert.match(request.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(await f.adapter.respond(command(request, { action: "allow_once" })), { status: "completed" });
  assert.equal(f.reads, 2);
  assert.deepEqual(f.calls, [{ name: "permission", value: { requestId: "permission", result: { kind: "approve-once" } } }]);
  f.items = [permission("denial")];
  const denial = await first(f.adapter);
  await f.adapter.respond(command(denial, { action: "deny" }));
  assert.deepEqual(f.calls[1].value.result, { kind: "reject" });
  await assert.rejects(f.adapter.respond(command(request, { action: "approve-always" })), InputRejected);
  assert.equal(f.calls.length, 2);
});

test("permission fingerprints cover raw changed data, not its redacted representation", async () => {
  const f = fixture({ secrets: ["first-private", "second-private"] });
  f.items = [permission("permission", "first-private")];
  const initial = await first(f.adapter);
  f.items = [permission("permission", "second-private")];
  const changed = await first(f.adapter);
  assert.notEqual(initial.fingerprint, changed.fingerprint);
  assert.equal(initial.details, changed.details);
  await assert.rejects(f.adapter.respond(command(initial, { action: "allow_once" })), /stale/);
  assert.equal(f.calls.length, 0);
});

test("complete and oversized permission details remain reviewable and approve once", async () => {
  const f = fixture();
  const text = "reviewed command ".repeat(1200);
  f.items = [permission("large-complete", text)];
  const request = await first(f.adapter);
  assert.ok(request.details.length > 8192);
  assert.ok(request.details.length <= 32768);
  assert.equal(request.truncated, undefined);
  assert.equal(request.canRespond, true);
  assert.equal(JSON.parse(request.details).fullCommandText, text);
  await f.adapter.respond(command(request, { action: "allow_once" }));
  assert.deepEqual(f.calls[0].value, { requestId: "large-complete", result: { kind: "approve-once" } });
  await assert.rejects(f.adapter.respond(command(request, { action: "allow_once" })), InputRejected);
  f.items = [permission("still-oversized", "x".repeat(40000))];
  const oversized = await first(f.adapter);
  assert.equal(oversized.truncated, true);
  assert.equal(oversized.canRespond, true);
  await f.adapter.respond(command(oversized, { action: "allow_once" }));
  assert.deepEqual(f.calls[1].value, { requestId: "still-oversized", result: { kind: "approve-once" } });
});

test("stale, removed and SDK-resolved requests are rejected without fabricated success", async () => {
  const f = fixture();
  f.items = [permission()];
  const initial = await first(f.adapter);
  f.items = [permission("permission", "pwd")];
  await assert.rejects(f.adapter.respond(command(initial, { action: "allow_once" })), /stale/);
  f.items = [];
  await assert.rejects(f.adapter.respond(command(initial, { action: "deny" })), /stale/);
  f.adapter.observe(question());
  const q = await first(f.adapter);
  f.result = { success: false };
  await assert.rejects(f.adapter.respond(command(q, { action: "answer", answer: "A", wasFreeform: false })), InputRejected);
  assert.deepEqual((await f.adapter.snapshot()).requests, []);
  assert.equal(f.calls.length, 1);
});

test("SDK exceptions propagate untouched for durable delivery_unknown handling", async () => {
  const f = fixture();
  f.adapter.observe(question());
  const q = await first(f.adapter);
  const error = new Error("SDK transport failed");
  f.result = error;
  await assert.rejects(f.adapter.respond(command(q, { action: "answer", answer: "A", wasFreeform: false })), err => err === error);
  assert.equal((await f.adapter.snapshot()).requests.length, 1);
});

test("question choices and explicitly allowed freeform input are validated", async () => {
  const f = fixture();
  f.adapter.observe(question());
  let q = await first(f.adapter);
  for (const response of [
    { action: "answer", answer: "C", wasFreeform: false },
    { action: "answer", answer: "C", wasFreeform: true },
    { action: "answer", answer: "", wasFreeform: false },
    { action: "submit", values: {} }, { action: "deny" },
  ]) await assert.rejects(f.adapter.respond(command(q, response)), InputRejected);
  await f.adapter.respond(command(q, { action: "answer", answer: "B", wasFreeform: false }));
  assert.deepEqual(f.calls[0], { name: "question", value: { requestId: "question", response: { answer: "B", wasFreeform: false } } });
  f.adapter.observe(question("free", { choices: undefined, allowFreeform: true }));
  q = await first(f.adapter);
  await f.adapter.respond(command(q, { action: "answer", answer: "My response", wasFreeform: true }));
  assert.equal(f.calls.length, 2);
});

test("form normalization preserves supported constraints, choices and defaults", async () => {
  const f = fixture();
  const properties = {
    name: { type: "string", minLength: 2, maxLength: 8, default: "Jane" },
    count: { type: "integer", minimum: 1, maximum: 3 },
    amount: { type: "number", minimum: 0 },
    enabled: { type: "boolean", default: false },
    color: { type: "string", enum: ["r", "b"], enumNames: ["Red", "Blue"] },
    size: { type: "string", oneOf: [{ const: "s", title: "Small" }] },
    tags: { type: "array", items: { type: "string", enum: ["x", "y"] } },
    labels: { type: "array", items: { anyOf: [{ const: "z", title: "Zed" }] } },
  };
  f.adapter.observe(form(properties, { requestedSchema: { type: "object", properties, required: ["name", "count"] } }));
  const request = await first(f.adapter);
  assert.equal(request.canRespond, true);
  assert.deepEqual(request.fields[0], { name: "name", title: "name", type: "string", required: true, minLength: 2, maxLength: 8, default: "Jane" });
  assert.deepEqual(request.fields[4].options, [{ value: "r", label: "Red" }, { value: "b", label: "Blue" }]);
  for (const values of [
    {}, { name: "A", count: 2 }, { name: "Alex", count: 1.5 }, { name: "Alex", count: 4 },
    { name: "Alex", count: 1, enabled: "yes" }, { name: "Alex", count: 1, color: 2 },
    { name: "Alex", count: 1, extra: true }, { name: "Alex", count: 1, tags: ["x", "x"] },
    { name: "Alex", count: 1, tags: ["custom-one", "custom-two"] },
  ]) await assert.rejects(f.adapter.respond(command(request, { action: "submit", values })), InputRejected);
  const values = { name: "Alex", count: 2, amount: 0.5, enabled: true, color: "r", size: "s", tags: ["x"], labels: ["z"] };
  await f.adapter.respond(command(request, { action: "submit", values }));
  assert.equal(f.calls[0].name, "form");
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[0].value)), { requestId: "form", result: { action: "accept", content: values } });
});

test("form choices accept custom strings and one custom multiselect value through the native SDK", async () => {
  const f = fixture();
  f.adapter.observe(form({
    mode: { type: "string", enum: ["fast", "safe"] },
    provider: { type: "string", oneOf: [{ const: "default", title: "Default provider" }] },
    features: { type: "array", items: { type: "string", enum: ["logs", "metrics"] } },
  }));
  const request = await first(f.adapter);
  assert.equal(request.allowFreeform, true);
  const values = { mode: "balanced", provider: "private", features: ["logs", "custom tracing"] };
  await f.adapter.respond(command(request, { action: "submit", values }));
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[0].value.result.content)), values);
});

test("forms support native decline and cancel, and omit content", async () => {
  const f = fixture();
  for (const action of ["decline", "cancel"]) {
    f.adapter.observe(form());
    await f.adapter.respond(command(await first(f.adapter), { action }));
    assert.deepEqual(f.calls.at(-1), { name: "form", value: { requestId: "form", result: { action } } });
  }
});

test("ask_user forms allow an omitted object type and preserve boolean and labeled-choice defaults", async () => {
  const examples = [
    { properties: { new_worktree: { type: "boolean", title: "Use a separate worktree", default: true } },
      values: { new_worktree: false } },
    { properties: {
      installation: { type: "string", title: "Installation", oneOf: [
        { const: "preinstalled", title: "Preinstalled image" }, { const: "native", title: "Install in the task" },
      ], default: "preinstalled" },
      version: { type: "string", title: "Exact version", default: "2.1.198" },
    }, values: { installation: "native", version: "2.1.198" } },
  ];
  for (const example of examples) {
    const f = fixture();
    f.adapter.observe(form(example.properties, { requestedSchema: { properties: example.properties } }));
    const request = await first(f.adapter);
    assert.equal(request.canRespond, true);
    assert.equal(request.localReason, undefined);
    for (const field of request.fields) assert.equal(field.default, example.properties[field.name].default);
    if (request.fields[0].name === "installation") {
      assert.equal(request.fields[0].type, "select");
      assert.deepEqual(request.fields[0].options, [
        { value: "preinstalled", label: "Preinstalled image" }, { value: "native", label: "Install in the task" },
      ]);
    }
    await f.adapter.respond(command(request, { action: "submit", values: example.values }));
    assert.deepEqual(JSON.parse(JSON.stringify(f.calls)), [
      { name: "form", value: { requestId: "form", result: { action: "accept", content: example.values } } },
    ]);
  }
});

test("omitted object type does not permit explicit non-object types or missing properties", async () => {
  const f = fixture();
  for (const schema of [
    { type: "array", properties: { enabled: { type: "boolean" } } },
    { type: null, properties: { enabled: { type: "boolean" } } },
    { properties: [] }, {}, { properties: { value: { type: "object" } } },
  ]) {
    f.adapter.observe(form({}, { requestedSchema: schema }));
    assert.equal((await first(f.adapter)).canRespond, false);
  }
  assert.equal(f.calls.length, 0);
});

test("extra JSON Schema metadata stays actionable while structurally unsupported schemas and URL forms remain non-actionable", async () => {
  const f = fixture();
  for (const property of [
    { type: "string", format: "email" },
    { type: "string", pattern: "^x" },
    { type: "number", exclusiveMinimum: 0 },
    { type: "array", minItems: 1, items: { type: "string", enum: ["A"] } },
    { type: "string", oneOf: [{ const: "A", title: "a", extra: true }] },
  ]) {
    f.adapter.observe(form({ field: property }));
    const request = await first(f.adapter);
    assert.equal(request.canRespond, true);
    assert.equal(request.localReason, undefined);
    f.adapter.observe({ type: "elicitation.completed", data: { requestId: "form" } });
  }
  for (const property of [
    { type: "object", properties: {} },
    { type: "string", enum: ["A"], enumNames: ["a", "b"] },
    { type: "string", enum: Array.from({ length: 65 }, (_, i) => String(i)) },
  ]) {
    f.adapter.observe(form({ field: property }));
    const request = await first(f.adapter);
    assert.equal(request.canRespond, false);
    assert.match(request.localReason, /schema/);
    await assert.rejects(f.adapter.respond(command(request, { action: "submit", values: {} })), InputRejected);
  }
  f.adapter.observe(form({}, { mode: "url", url: "https://example.test/private" }));
  assert.equal((await first(f.adapter)).canRespond, false);
  assert.equal(f.calls.length, 0);
});

test("completion cleanup is scoped by kind and agent identity; no answers are read or retained", async () => {
  const f = fixture();
  f.adapter.observe(question("same"));
  f.adapter.observe(question("same", {}, "child"));
  f.adapter.observe(form({}, { requestId: "same" }, "child"));
  const requests = (await f.adapter.snapshot()).requests;
  assert.equal(requests.length, 3);
  assert.notEqual(requests[0].fingerprint, requests[1].fingerprint);
  assert.equal(requests[0].canRespond, false);
  assert.equal(requests[1].canRespond, false);
  const completion = { requestId: "same" };
  Object.defineProperty(completion, "answer", { get() { throw new Error("Never inspect private answer"); } });
  f.adapter.observe({ type: "user_input.completed", agentId: "child", data: completion });
  let remaining = (await f.adapter.snapshot()).requests;
  assert.equal(remaining.length, 2);
  assert.equal(remaining[0].agentId, undefined);
  assert.equal(remaining[0].canRespond, true);
  f.adapter.observe({ type: "elicitation.completed", data: { requestId: "same", content: { private: "answer" } } });
  assert.equal((await f.adapter.snapshot()).requests.length, 2);
  f.adapter.observe({ type: "elicitation.completed", agentId: "child", data: { requestId: "same" } });
  f.adapter.observe({ type: "user_input.completed", data: completion });
  remaining = (await f.adapter.snapshot()).requests;
  assert.deepEqual(remaining, []);
});

test("a reused question ID cannot accept a response to an earlier incarnation", async () => {
  const f = fixture();
  f.adapter.observe(question());
  const before = await first(f.adapter);
  f.adapter.observe(question());
  assert.equal((await first(f.adapter)).fingerprint, before.fingerprint);
  f.adapter.observe({ type: "user_input.completed", data: { requestId: "question" } });
  f.adapter.observe(question());
  assert.notEqual((await first(f.adapter)).fingerprint, before.fingerprint);
  await assert.rejects(f.adapter.respond(command(before, { action: "answer", answer: "A", wasFreeform: false })), /stale/);
});

test("bounded redacted public details never expose hidden fields while remaining actionable", async () => {
  const f = fixture({ secrets: ["credential-value"] });
  f.items = [{
    requestId: "permission", request: { kind: "commands", commands: ["credential-value"], reasoningText: "PRIVATE", encryptedContent: "CIPHER" },
  }];
  const request = await first(f.adapter);
  assert.equal(request.redacted, true);
  assert.equal(request.canRespond, true);
  assert.doesNotMatch(JSON.stringify(request), /credential-value|PRIVATE|CIPHER/);
  await f.adapter.respond(command(request, { action: "allow_once" }));
  f.items = [permission("permission", "x".repeat(40000))];
  const long = await first(f.adapter);
  assert.equal(long.truncated, true);
  assert.equal(long.canRespond, true);
  assert.ok((long.details?.length ?? 0) <= 32768);
  await f.adapter.respond(command(long, { action: "allow_once" }));
  f.adapter.observe(question("huge", { question: "x".repeat(1_000_000) }));
  f.items = [];
  const huge = await first(f.adapter);
  assert.equal(huge.truncated, true);
  assert.equal(huge.canRespond, true);
  assert.ok(huge.message.length <= 8192);
  await f.adapter.respond(command(huge, { action: "answer", answer: "A", wasFreeform: false }));
});

test("pending maps, list pages and aggregate payloads are bounded with explicit incompleteness", async () => {
  const f = fixture();
  for (let i = 0; i < 40; i++) f.adapter.observe(question(`q${i}`));
  const page = await f.adapter.snapshot();
  assert.equal(page.requests.length, 16);
  assert.equal(page.requests[0].requestId, "q8");
  assert.equal(page.incomplete, true);
  assert.match(page.note, /limits/);
  for (let i = 8; i < 40; i++) f.adapter.observe({ type: "user_input.completed", data: { requestId: `q${i}` } });
  assert.deepEqual((await f.adapter.snapshot()).requests, []);
  for (let i = 0; i < 32; i++) f.adapter.observe(question(`big${i}`, { question: "\n".repeat(8192) }));
  assert.notEqual((await first(f.adapter)).requestId, "big0");
  f.adapter.close();
  assert.deepEqual((await f.adapter.snapshot()).requests, []);
});

test("permission reads coalesce for concurrent snapshots and close discards late results", async () => {
  const f = fixture();
  let resolve;
  let reads = 0;
  f.rpc.permissions.pendingRequests = () => { reads++; return new Promise(done => { resolve = done; }); };
  const snapshots = Array.from({ length: 50 }, () => f.adapter.snapshot());
  assert.equal(reads, 1);
  f.adapter.close();
  resolve({ items: [permission()] });
  for (const result of await Promise.all(snapshots)) assert.deepEqual(result.requests, []);
});

test("inflight permission reads are followed by a fresh validation before approval", async () => {
  const f = fixture();
  f.items = [permission()];
  const request = await first(f.adapter);
  let resolve;
  let reads = 0;
  f.rpc.permissions.pendingRequests = async () => {
    reads++;
    return reads === 1 ? new Promise(done => { resolve = done; }) : { items: [] };
  };
  const snapshot = f.adapter.snapshot();
  const response = f.adapter.respond(command(request, { action: "allow_once" }));
  resolve({ items: [permission()] });
  await snapshot;
  await assert.rejects(response, /stale/);
  assert.equal(reads, 2);
  assert.equal(f.calls.length, 0);
});

test("unsupported SDK and event types do not synthesize actions or activity", async () => {
  const adapter = createInteractions({ session: {} });
  assert.equal(adapter.supported, false);
  assert.equal(adapter.observe({ type: "assistant.message", data: {} }), false);
  assert.equal(adapter.observe(question()), true);
  const request = await first(adapter);
  assert.equal(request.canRespond, false);
  assert.equal((await adapter.snapshot()).incomplete, true);
  await assert.rejects(adapter.respond(command(request, { action: "answer", answer: "A", wasFreeform: false })), InputRejected);
});

test("field and choice limits reject oversized schemas instead of silently dropping constraints", async () => {
  const f = fixture();
  f.adapter.observe(form(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f${i}`, { type: "boolean" }]))));
  assert.equal((await first(f.adapter)).canRespond, false);
  f.adapter.observe({ type: "elicitation.completed", data: { requestId: "form" } });
  f.adapter.observe(question("large-choices", { choices: Array.from({ length: 65 }, (_, i) => `choice${i}`) }));
  assert.equal((await first(f.adapter)).canRespond, false);
  f.adapter.observe({ type: "user_input.completed", data: { requestId: "large-choices" } });
  f.adapter.observe(question("valid-choices", { choices: Array.from({ length: 64 }, (_, i) => `choice${i}`) }));
  assert.equal((await first(f.adapter)).choices.length, 64);
  assert.equal((await first(f.adapter)).canRespond, true);
});

test("redacted form defaults and choices remain actionable while never leaking secrets", async () => {
  const f = fixture({ secrets: ["private-value"] });
  f.adapter.observe(form({ field: { type: "string", enum: ["private-value"], default: "private-value" } }));
  const request = await first(f.adapter);
  assert.equal(request.canRespond, true);
  assert.equal(request.redacted, true);
  assert.doesNotMatch(JSON.stringify(request), /private-value/);
  f.adapter.observe({ type: "elicitation.completed", data: { requestId: "form", content: { field: "another-private-value" } } });
  assert.doesNotMatch(JSON.stringify(await f.adapter.snapshot()), /private-value/);
});

test("pendingCount is lightweight and notifications fire only for actual pending changes", async () => {
  const f = fixture();
  assert.equal(f.adapter.pendingCount, 0);
  assert.equal(f.reads, 0);
  f.adapter.observe(question());
  assert.equal(f.adapter.pendingCount, 1);
  assert.equal(f.changes, 1);
  f.adapter.observe(question());
  f.adapter.observe({ type: "user_input.completed", agentId: "other", data: { requestId: "question" } });
  f.adapter.observe({ type: "user_input.requested", data: {} });
  await f.adapter.snapshot();
  await f.adapter.snapshot();
  assert.equal(f.changes, 1);
  f.items = [permission()];
  await f.adapter.snapshot();
  assert.equal(f.adapter.pendingCount, 2);
  assert.equal(f.changes, 2);
  await f.adapter.snapshot();
  assert.equal(f.changes, 2);
  f.items = [permission("permission", "pwd")];
  await f.adapter.snapshot();
  assert.equal(f.changes, 3);
  f.items = [permission("permission", "x".repeat(100_000))];
  await f.adapter.snapshot();
  await f.adapter.snapshot();
  assert.equal(f.changes, 4);
  f.items = [];
  await f.adapter.snapshot();
  assert.equal(f.changes, 5);
  f.adapter.observe({ type: "user_input.completed", data: { requestId: "question" } });
  assert.equal(f.adapter.pendingCount, 0);
  assert.equal(f.changes, 6);
});

test("late response confirmation cannot erase a newly observed request reusing the same ID", async () => {
  const f = fixture();
  f.adapter.observe(question());
  const original = await first(f.adapter);
  let resolve;
  f.rpc.ui.handlePendingUserInput = () => new Promise(done => { resolve = done; });
  const response = f.adapter.respond(command(original, { action: "answer", answer: "A", wasFreeform: false }));
  f.adapter.observe({ type: "user_input.completed", data: { requestId: "question" } });
  f.adapter.observe(question("question", { question: "A new question" }));
  const changes = f.changes;
  resolve({ success: true });
  await response;
  assert.equal(f.adapter.pendingCount, 1);
  assert.equal((await first(f.adapter)).message, "A new question");
  assert.equal(f.changes, changes);
});

test("form dictionaries preserve own prototype-like names without changing object prototypes", async () => {
  const f = fixture();
  const properties = JSON.parse('{"__proto__":{"type":"string"},"constructor":{"type":"boolean"},"toString":{"type":"integer"}}');
  f.adapter.observe(form(properties, {
    requestedSchema: { type: "object", properties, required: ["__proto__", "constructor", "toString"] },
  }));
  const request = await first(f.adapter);
  assert.equal(request.canRespond, true);
  const values = JSON.parse('{"__proto__":"user value","constructor":false,"toString":3}');
  await f.adapter.respond(command(request, { action: "submit", values }));
  const content = f.calls[0].value.result.content;
  assert.equal(Object.getPrototypeOf(content), null);
  assert.equal(Object.hasOwn(content, "__proto__"), true);
  assert.equal(content.__proto__, "user value");
  assert.equal(content.constructor, false);
  assert.equal(content.toString, 3);
  assert.equal(Object.hasOwn(Object.prototype, "user value"), false);
});

test("inherited form values and schema properties cannot satisfy required own keys", async () => {
  const f = fixture();
  f.adapter.observe(form({ name: { type: "string" } }, {
    requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  }));
  const request = await first(f.adapter);
  await assert.rejects(f.adapter.respond(command(request, {
    action: "submit", values: Object.create({ name: "Inherited value" }),
  })), InputRejected);
  assert.equal(f.calls.length, 0);
  f.adapter.observe(form({}, {
    requestedSchema: { type: "object", properties: Object.create({ constructor: { type: "string" } }), required: ["constructor"] },
  }));
  assert.equal((await first(f.adapter)).canRespond, false);
});

test("hook-resolved permissions cannot become actionable during native-list or completion lag", async () => {
  const f = fixture();
  assert.equal(f.adapter.observe({ type: "permission.requested", data: { requestId: "permission", resolvedByHook: true } }), true);
  assert.deepEqual((await f.adapter.snapshot()).requests, []);
  f.items = [permission()];
  let request = await first(f.adapter);
  assert.equal(request.canRespond, false);
  assert.match(request.localReason, /hook/);
  await assert.rejects(f.adapter.respond(command(request, { action: "allow_once" })), InputRejected);
  f.adapter.observe({ type: "permission.completed", data: { requestId: "permission" } });
  request = await first(f.adapter);
  assert.equal(request.canRespond, false);
  assert.equal(f.calls.length, 0);
  f.items = [];
  await f.adapter.snapshot();
  f.items = [permission("permission", "new independent request")];
  assert.equal((await first(f.adapter)).canRespond, true);
});

test("late hook resolution invalidates an already displayed permission fingerprint", async () => {
  const f = fixture();
  f.items = [permission()];
  const initial = await first(f.adapter);
  f.adapter.observe({ type: "permission.requested", data: { requestId: "permission", resolvedByHook: true } });
  const blocked = await first(f.adapter);
  assert.notEqual(blocked.fingerprint, initial.fingerprint);
  assert.equal(blocked.canRespond, false);
  await assert.rejects(f.adapter.respond(command(initial, { action: "allow_once" })), InputRejected);
  assert.equal(f.calls.length, 0);
});

test("child hook notifications cannot erase another agent's identified permission", async () => {
  const f = fixture();
  f.items = [{ ...permission(), agentId: "other-child" }];
  const initial = await first(f.adapter);
  f.adapter.observe({ type: "permission.requested", agentId: "child", data: { requestId: "permission", resolvedByHook: true } });
  f.adapter.observe({ type: "permission.completed", agentId: "child", data: { requestId: "permission" } });
  const after = await first(f.adapter);
  assert.equal(after.fingerprint, initial.fingerprint);
  assert.equal(after.canRespond, true);
  assert.equal(f.adapter.pendingCount, 1);
});

test("snapshot UTF-8 bytes stay below 128 KiB without partially dropping request fields", async () => {
  const f = fixture();
  const choices = Array.from({ length: 32 }, (_, i) => `${i}${"界".repeat(500)}`);
  for (let i = 0; i < 16; i++) f.adapter.observe(question(`q${i}`, { choices, question: "界".repeat(4000) }));
  const snapshot = await f.adapter.snapshot();
  assert.ok(snapshot.requests.length > 0);
  assert.ok(snapshot.requests.length < 16);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= 128 * 1024);
  assert.match(snapshot.note, /limits/);
  for (const request of snapshot.requests) {
    assert.equal(request.choices.length, 32);
    assert.equal(request.canRespond, true);
  }
});

test("combined hydrated and ephemeral pending count cannot exceed protocol maximum", async () => {
  const f = fixture();
  f.items = Array.from({ length: 80 }, (_, i) => permission(`p${i}`));
  for (let i = 0; i < 80; i++) f.adapter.observe(question(`q${i}`));
  await f.adapter.snapshot();
  assert.equal(f.adapter.pendingCount, 64);
});

test("confirmed permission success cannot be approved twice while native completion propagation lags", async () => {
  const f = fixture();
  f.items = [permission()];
  const request = await first(f.adapter);
  await f.adapter.respond(command(request, { action: "allow_once" }));
  assert.deepEqual((await f.adapter.snapshot()).requests, []);
  await assert.rejects(f.adapter.respond(command(request, { action: "allow_once" })), /stale/);
  assert.equal(f.adapter.pendingCount, 0);
  assert.equal(f.calls.length, 1);
  f.items = [];
  await f.adapter.snapshot();
  f.items = [permission()];
  assert.equal((await first(f.adapter)).canRespond, true);
});

test("SDK stale rejection also suppresses a lagging permission snapshot without reporting success", async () => {
  const f = fixture();
  f.items = [permission()];
  const request = await first(f.adapter);
  f.result = { success: false };
  await assert.rejects(f.adapter.respond(command(request, { action: "allow_once" })), /stale/);
  assert.deepEqual((await f.adapter.snapshot()).requests, []);
  await assert.rejects(f.adapter.respond(command(request, { action: "deny" })), /stale/);
  assert.equal(f.calls.length, 1);
});
