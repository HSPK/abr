import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { projectInspection, createInspectionReads } from "../../extensions/copilot/session-inspection.mjs";
import { detailSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { inspectionSnapshotSchema, type InspectionResult } from "../../dist/protocol/session-inspection-protocol.js";
import { enrichNativeTodos } from "../../dist/history/native-todos.js";

function contextAttribution() {
  return { totalTokens: 1000, limit: 10000, promptTokenLimit: 9000, bufferTokens: 1000, compactionThreshold: 7200,
    modelId: "recorded-model", modelSource: "selected", compactions: { count: 2 },
    categories: { systemPrompt: 100, customInstructions: 100, systemTools: 200, mcpTools: 100, messages: 500, freeSpace: 8000, buffer: 1000 },
    entries: [
      { id: "system:tools", kind: "system", label: "System tools", tokens: 200 },
      { id: "toolDefinition:bash", kind: "toolDefinition", label: "bash", tokens: 100, parentId: "system:tools" },
    ],
  };
}

test("inspection strings avoid object traversal state and absent-secret splits without sharing cycle state", context => {
  const weakSets = context.mock.method(globalThis, "WeakSet");
  const splits = context.mock.method(String.prototype, "split");
  const snapshot = projectInspection("tasks", { tasks: Array.from({ length: 64 }, (_, id) => ({
    id: `live-${id}`, type: "agent", status: "running", description: "Public metadata",
  })) }, ["not-present-credential"]);
  const allocations = weakSets.mock.callCount(), splitCalls = splits.mock.callCount();
  context.mock.restoreAll();
  assert.ok(snapshot.kind === "tasks");
  assert.equal(snapshot.rows.length, 64);
  assert.equal(snapshot.rows[63]?.description, "Public metadata");
  assert.equal(allocations, 0);
  assert.equal(splitCalls, 0);

  const source: Record<string, unknown> = {
    content: "Bearer fixture-auth token=value\n-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-key\n-----END OPENSSH PRIVATE KEY-----",
    password: "hidden", reasoningText: "private reasoning",
    messages: [{ role: "developer", content: "private instructions" }, { role: "user", content: "Visible" }],
  };
  source.loop = source;
  const first = detailSnapshot(source);
  assert.deepEqual(detailSnapshot(source), first);
  assert.equal(first.truncated, true);
  assert.equal(first.redacted, true);
  assert.deepEqual(JSON.parse(first.text), {
    content: "Bearer [redacted] token=[redacted]\n[redacted private key]",
    password: "[redacted]", messages: [{ role: "user", content: "Visible" }], loop: "[circular]",
  });
});

test("detail text boundaries redact complete known and quoted credentials without splitting surrogate pairs", () => {
  const secret = "CREDENTIAL-" + "s".repeat(2048);
  for (const [value, secrets, limit, expected] of [
    [`prefix:${secret}:suffix`, [secret], 32, { text: "prefix:[redacted]:suffix", truncated: false, redacted: true }],
    ['password="private words', [], 64, { text: "password=[redacted]", truncated: false, redacted: true }],
    ["ab\u{1f600}", [], 3, { text: "ab", truncated: true, redacted: false }],
  ] as const) {
    assert.deepEqual(detailSnapshot(value, secrets, { limit }), expected);
  }
});

test("public panel labels and tool fields retain ordinary words and usage counters", () => {
  const fields = { tokenCount: 16, passwordPolicy: "Basic rules", cookiePath: "/docs", secretName: "example" };
  assert.deepEqual(JSON.parse(detailSnapshot(fields).text), fields);
  const snapshot = projectInspection("tasks", { tasks: [{ id: "1", type: "shell", description: "Basic usage" }] });
  assert.ok(snapshot.kind === "tasks");
  assert.equal(snapshot.rows[0]?.description, "Basic usage");
});

test("shell reads isolate concurrent tasks, bound detached output and reject reused task IDs", async () => {
  const tasks = ["one", "two", "reused"].map(id => ({ type: "shell", id, command: `echo ${id}`, startedAt: "first", attachmentMode: "detached" }));
  const reads = createInspectionReads({ rpc: { tasks: {
    list: async () => ({ tasks }),
    getProgress: async ({ id }) => {
      if (id === "one") throw new Error("Unavailable");
      if (id === "reused") tasks[2]!.startedAt = "second";
      return { progress: { type: "shell", recentOutput: `\x1b[32m${id}\x1b[0m` } };
    },
    readOutput: async ({ id, waitMs }) => {
      assert.equal(id, "one"); assert.equal(waitMs, 0);
      return { text: "a".repeat(20000), cursor: "private-cursor" };
    },
  } } });
  const read = (id: string) => new Promise<InspectionResult>(resolve => reads.read({
    type: "session-inspection-request", requestId: randomUUID(), sessionId: "fixture", generation: "one",
    kind: "tasks", shell: { id, startedAt: "first" },
  }, resolve));
  const [first, second, reused] = await Promise.all([read("one"), read("two"), read("reused")]);
  reads.close();
  assert.ok(first.status === "ok" && first.snapshot.kind === "tasks");
  assert.equal(first.snapshot.detail?.output?.text.length, 8192);
  assert.equal(first.snapshot.detail?.output?.truncated, true);
  assert.doesNotMatch(JSON.stringify(first), /private-cursor/);
  assert.ok(second.status === "ok" && second.snapshot.kind === "tasks");
  assert.equal(second.snapshot.detail?.output?.text, "two");
  assert.equal(second.snapshot.detail?.command?.text, "echo two");
  assert.equal(reused.status, "error");
});

test("context attribution preserves native rollups and parent identity without copying prompt bodies", () => {
  const source = contextAttribution();
  const snapshot = projectInspection("context", { contextAttribution: { ...source, prompt: "PRIVATE_PROMPT",
    entries: [...source.entries, { id: "skill:secret-value", kind: "new-kind", label: "secret-value", tokens: 0,
      attributes: { body: "PRIVATE_BODY", path: "PRIVATE_PATH" } }] } }, ["secret-value"]);
  assert.equal(inspectionSnapshotSchema.safeParse(snapshot).success, true);
  if (snapshot.kind !== "context" || !snapshot.summary) throw new Error("Missing context");
  assert.equal(snapshot.summary.totalTokens, 1000);
  assert.deepEqual(snapshot.summary.categories, source.categories);
  assert.equal(snapshot.rows[1]?.parentId, snapshot.rows[0]?.id);
  assert.equal(snapshot.rows[2]?.kind, "new-kind");
  assert.equal(snapshot.rows[2]?.tokens, 0);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_|secret-value/);
  const large = projectInspection("context", { contextAttribution: { ...source,
    entries: Array.from({ length: 150 }, (_, id) => ({ id: `tool:${id}`, kind: "tool", label: "界".repeat(1000), tokens: id })) } });
  assert.equal(inspectionSnapshotSchema.safeParse(large).success, true);
  assert.equal(large.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(large)) <= 96 * 1024);
  assert.throws(() => projectInspection("context", {}), /Missing/);
  assert.throws(() => projectInspection("context", { contextAttribution: { ...source, totalTokens: -1 } }), /Invalid/);
  const empty = projectInspection("context", { contextAttribution: null });
  assert.ok(empty.kind === "context" && empty.summary === null);
});

test("context inspection is lazy and uses only the native attribution read", async () => {
  let calls = 0;
  const reads = createInspectionReads({ rpc: { metadata: { getContextAttribution: async () => {
    calls++; return { contextAttribution: contextAttribution() };
  } }, commands: { list: () => assert.fail("Do not discover or execute context commands") } } });
  assert.deepEqual(reads.kinds, ["context"]);
  assert.equal(calls, 0);
  const frame = { type: "session-inspection-request" as const, requestId: randomUUID(), sessionId: "source", generation: "one", kind: "context" as const };
  const results: InspectionResult[] = [];
  reads.read(frame, reply => results.push(reply));
  reads.read({ ...frame, requestId: randomUUID() }, reply => results.push(reply));
  await delay(0);
  assert.equal(calls, 1);
  assert.equal(results.length, 2);
  assert.ok(results.every(result => result.status === "ok" && result.snapshot.kind === "context"));
  reads.close();
});

test("session inspection only projects bounded public task metadata, prioritizing live work", () => {
  const tasks = Array.from({ length: 150 }, (_, index) => ({ id: `idle-${index}`, type: "agent", status: "idle", description: "Resumable" }));
  tasks.push({ id: "live", type: "agent", status: "running", description: "Current work" });
  const snapshot = projectInspection("tasks", { tasks: [{ id: "private", type: "agent", status: "idle",
    displayName: "Recorded worker", description: "Known secret fixture-secret-value", prompt: "PRIVATE_PROMPT",
    result: "PRIVATE_RESULT", latestResponse: "PRIVATE_RESPONSE", resolvedModel: "recorded-model" }, ...tasks] }, ["fixture-secret-value"]);
  assert.equal(inspectionSnapshotSchema.safeParse(snapshot).success, true);
  assert.equal(snapshot.rows.length, 128);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.kind, "tasks");
  if (snapshot.kind !== "tasks") throw new Error("Expected tasks");
  assert.equal(snapshot.rows[0]?.id, "live", "idle agents must not crowd running tasks out of the bounded list");
  assert.equal(snapshot.rows[1]?.displayName, "Recorded worker");
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_|fixture-secret-value/);
  const todos = projectInspection("todos", { rows: Array.from({ length: 128 }, (_, id) => ({ id: String(id), description: "界".repeat(10000), status: "pending" })) });
  assert.equal(todos.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(todos)) <= 96 * 1024);
});

test("quota retains explicit zero, keeps advisory balances separate, and never invents monthly use", () => {
  const snapshot = projectInspection("quota", { planTier: "business", snapshots: {
    premium: { usedRequests: 0, entitlementRequests: 100, remainingPercentage: 100, isUnlimitedEntitlement: false },
  }, providerQuotas: [
    { quotaId: "balance", provider: { id: "provider", kind: "m365", label: "Work" }, observationKind: "account_snapshot",
      quantityKind: "advisory_balance", accessState: "allowed", capacityState: "available", unit: "ai_credits",
      availableQuantity: 40, entitledQuantity: 100, monthlyUsage: { state: "unavailable", consumedQuantity: 60, unit: "ai_credits" } },
    { quotaId: "month", provider: { id: "provider", label: "Work" }, observationKind: "account_snapshot",
      quantityKind: "none", monthlyUsage: { state: "available", consumedQuantity: 0, unit: "ai_credits" } },
    { quotaId: "failed", provider: { id: "provider", label: "Work" }, acquisitionStatus: "failed",
      availableQuantity: 0, quantityKind: "authoritative_budget", budgetMetadata: { consumed: 100, entitlement: 100, remainingPercentage: 0 } },
  ] });
  assert.equal(inspectionSnapshotSchema.safeParse(snapshot).success, true);
  if (snapshot.kind !== "quota") throw new Error("Expected quota");
  const advisory = snapshot.rows.find(row => row.label?.endsWith("balance"))!;
  assert.equal(advisory.available, 40);
  assert.equal(advisory.used, undefined);
  assert.equal(advisory.remainingPercentage, undefined);
  assert.equal(advisory.monthlyUsed, undefined);
  assert.equal(snapshot.rows.find(row => row.label?.endsWith("month"))?.monthlyUsed, 0);
  assert.equal(snapshot.rows.find(row => row.id === "premium")?.used, 0);
  assert.equal(snapshot.rows.find(row => row.label?.endsWith("failed"))?.available, undefined);
});

test("SDK inspection reads coalesce and timed-out work is not duplicated", async () => {
  let resolve!: (value: unknown) => void, calls = 0;
  const reads = createInspectionReads({ rpc: { tasks: { list: () => { calls++; return new Promise(done => { resolve = done; }); } } } }, [], 10);
  const results: InspectionResult[] = [];
  const frame = () => ({ type: "session-inspection-request" as const, requestId: randomUUID(), sessionId: "session", generation: "one", kind: "tasks" as const });
  reads.read(frame(), value => results.push(value)); reads.read(frame(), value => results.push(value));
  await delay(25);
  assert.equal(calls, 1);
  assert.equal(results.length, 2);
  assert.ok(results.every(result => result.status === "error" && result.httpStatus === 504));
  reads.read(frame(), value => results.push(value));
  assert.equal(calls, 1);
  resolve({ tasks: [] });
  await delay(0);
  reads.close();
});

test("todo projections preserve natural order and dependencies, and native session.db enrichment merges todo_deps", async () => {
  const projected = projectInspection("todos", {
    rows: [
      { id: "first", title: "Audit", status: "done" },
      { id: "second", title: "Explore", status: "in_progress", dependsOn: ["first", "second"] },
    ],
    deps: [{ todo_id: "second", depends_on: "first" }],
  });
  assert.equal(inspectionSnapshotSchema.safeParse(projected).success, true);
  assert.equal(projected.kind, "todos");
  if (projected.kind !== "todos") throw new Error("Wrong kind");
  assert.deepEqual(projected.rows.map(row => row.id), ["first", "second"]);
  assert.deepEqual(projected.rows[1]?.dependsOn, ["first"]);

  const home = await mkdtemp(join(tmpdir(), "abr-native-todos-"));
  try {
    const sessionId = randomUUID();
    const dir = join(home, "session-state", sessionId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(dir, "session.db"));
    try {
      db.exec("CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT, description TEXT, status TEXT);");
      db.exec("CREATE TABLE todo_deps (todo_id TEXT, depends_on TEXT);");
      db.exec("INSERT INTO todos VALUES ('audit', 'Auditing', NULL, 'done'), ('research', 'Researching', NULL, 'done'), ('eval', 'Evaluating', NULL, 'in_progress'), ('update', 'Updating', NULL, 'pending');");
      db.exec("INSERT INTO todo_deps VALUES ('research', 'audit'), ('eval', 'audit'), ('update', 'research'), ('update', 'eval');");
    } finally {
      db.close();
    }
    const scrambled = {
      kind: "todos" as const, total: 4, truncated: false,
      rows: [
        { id: "eval", title: "Evaluating", status: "in_progress" },
        { id: "update", title: "Updating", status: "pending" },
        { id: "audit", title: "Auditing", status: "done" },
        { id: "research", title: "Researching", status: "done" },
      ],
    };
    const enriched = await enrichNativeTodos(sessionId, scrambled, home);
    assert.equal(inspectionSnapshotSchema.safeParse(enriched).success, true);
    assert.deepEqual(enriched.rows.map(row => row.id), ["audit", "research", "eval", "update"]);
    assert.deepEqual(enriched.rows[1]?.dependsOn, ["audit"]);
    assert.deepEqual(enriched.rows[2]?.dependsOn, ["audit"]);
    assert.deepEqual(enriched.rows[3]?.dependsOn, ["research", "eval"]);
    assert.deepEqual(await enrichNativeTodos(randomUUID(), scrambled, home), scrambled);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("inspection byte limits preserve the exact boundary and remove a row before marking truncation", () => {
  for (const size of [96 * 1024 - 1, 96 * 1024, 96 * 1024 + 1]) {
    const rows = Array.from({ length: 64 }, (_, id) => ({ id: String(id), description: id === 63 ? "" : "a".repeat(1490), status: "pending" }));
    const envelope = { kind: "todos", total: rows.length, truncated: false, rows };
    const padding = size - Buffer.byteLength(JSON.stringify(envelope));
    assert.ok(padding >= 0 && padding <= 2048, "Boundary fixture must fit an unshortened description");
    rows[63]!.description = "a".repeat(padding);
    assert.equal(Buffer.byteLength(JSON.stringify(envelope)), size);
    const snapshot = projectInspection("todos", { rows });
    assert.equal(snapshot.rows.length, size > 96 * 1024 ? 63 : 64);
    assert.equal(snapshot.truncated, size > 96 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 96 * 1024);
  }
});

test("inspection truncation charges UTF-8 and JSON escapes while keeping the original prefix", () => {
  const rows = Array.from({ length: 128 }, (_, id) => ({ id: String(id), description: '界\n"\\'.repeat(300), status: "pending" }));
  const expected = { kind: "todos", total: rows.length, truncated: false, rows: [...rows] };
  while (Buffer.byteLength(JSON.stringify(expected)) > 96 * 1024 && expected.rows.length) {
    expected.rows.pop(); expected.truncated = true;
  }
  assert.deepEqual(projectInspection("todos", { rows }), expected);
});

test("model catalog reads recover after SDK errors and return fresh reasoning options without prompts", async () => {
  let calls = 0;
  const reads = createInspectionReads({ rpc: { model: { getCurrent: async () => ({ modelId: "model" }), list: async () => {
    calls++;
    if (calls === 1) throw new Error("private-auth-failure");
    return { list: [{ id: `model-${calls}`, name: "Fresh model", supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high", capabilities: { supports: { vision: true } }, privateKey: "never-expose" }] };
  } } } }, [], 100);
  const read = () => new Promise<InspectionResult>(resolve => reads.read({
    type: "session-inspection-request", requestId: randomUUID(), sessionId: "session", generation: "one", kind: "models",
  }, resolve));
  const failed = await read(); assert.equal(failed.status, "error"); assert.doesNotMatch(JSON.stringify(failed), /private-auth/);
  await delay(0);
  const recovered = await read();
  assert.ok(recovered.status === "ok" && recovered.snapshot.kind === "models");
  assert.deepEqual(recovered.snapshot.rows, [{ id: "model-2", name: "Fresh model", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high", supportsImages: true }]);
  await delay(0);
  const fresh = await read();
  assert.ok(fresh.status === "ok" && fresh.snapshot.kind === "models");
  assert.equal(fresh.snapshot.rows[0]?.id, "model-3");
  assert.doesNotMatch(JSON.stringify(fresh), /privateKey|never-expose/);
  reads.close();
});
test("timed-out model reads never publish late metadata or multiply SDK calls", async () => {
  let resolve!: (value: { list: { id: string }[] }) => void, calls = 0, published = 0;
  const reads = createInspectionReads({ rpc: { model: { getCurrent: async () => ({}), list: () => {
    calls++; return new Promise(done => { resolve = done; });
  } } } }, [], 10, () => { published++; });
  const read = () => new Promise<InspectionResult>(done => reads.read({
    type: "session-inspection-request", requestId: randomUUID(), sessionId: "session", generation: "one", kind: "models",
  }, done));
  const result = await read(); assert.equal(result.status, "error");
  await read(); assert.equal(calls, 1);
  resolve({ list: [{ id: "late" }] }); await delay(0); assert.equal(published, 0);
  const next = read(); await delay(0); assert.equal(calls, 2);
  resolve({ list: [{ id: "fresh" }] }); assert.equal((await next).status, "ok"); assert.equal(published, 1);
  reads.close();
});
test("accounts inspection strictly projects bounded public rows without exposing credentials or altering targets", () => {
  const account = { accountId: "work:1", login: "octocat", active: true, supportsInference: true };
  const snapshot = projectInspection("accounts", [
    { ...account, authInfo: { token: "hidden" }, derivedFrom: "hidden", token: "hidden", statusMessage: "test-secret", switchable: false },
    null, { ...account, login: 1 }, { ...account, active: 1 }, { ...account, supportsInference: "true" },
    ...["", "x".repeat(257), "line\nbreak", "hidden-test-secret"].map(accountId => ({ ...account, accountId })),
  ], ["test-secret"]);
  assert.ok(snapshot.kind === "accounts");
  assert.deepEqual(snapshot.rows, [{ ...account, host: "", kind: "unknown", statusMessage: "[redacted]", switchable: false }]);
  assert.equal(inspectionSnapshotSchema.safeParse(snapshot).success, true);
  assert.equal(inspectionSnapshotSchema.safeParse({ ...snapshot, rows: [{ ...snapshot.rows[0], authInfo: {} }] }).success, false);
  assert.throws(() => projectInspection("accounts", { accounts: [account] }), /Missing accounts list/);
  const many = Array.from({ length: 70 }, (_, id) => ({ ...account, accountId: String(id) }));
  assert.equal(projectInspection("accounts", many).rows.length, 64);
  const large = projectInspection("accounts", many.map(row => ({ ...row, label: "界".repeat(256), statusMessage: "界".repeat(512) })));
  assert.ok(large.rows.length < 64 && large.truncated && Buffer.byteLength(JSON.stringify(large)) <= 96 * 1024);
});

test("model projection bounds catalogs and refuses altered or malformed selectable IDs", () => {
  const result = projectInspection("models", { list: [{ id: "secret-model" }, { id: "bad\nid" }, ...Array.from({ length: 300 }, (_, id) => ({ id: `m-${id}` }))] }, ["secret-model"]);
  assert.ok(result.kind === "models");
  assert.equal(result.rows.length, 128); assert.equal(result.truncated, true);
  assert.ok(result.rows.every(row => row.id.startsWith("m-")));
  assert.equal(inspectionSnapshotSchema.safeParse(result).success, true);
});

test("model context projection exposes only advertised tiers and valid public token limits", () => {
  const result = projectInspection("models", { list: [
    { id: "tiered", capabilities: { limits: { max_context_window_tokens: 1100000 } },
      billing: { tokenPrices: { maxPromptTokens: 200000, longContext: { maxPromptTokens: 1000000, privateKey: "never-expose" } } } },
    { id: "provider", supportedContextTiers: ["long_context", "default", "private-tier", "default"],
      capabilities: { limits: { max_prompt_tokens: 1000000 } } },
    { id: "legacy", capabilities: { limits: { max_context_window_tokens: 128000 } } },
    { id: "explicit", supportedContextTiers: ["default"], billing: { tokenPrices: { longContext: {} } } },
    { id: "malformed", supportedContextTiers: ["long_context"], capabilities: { limits: { max_context_window_tokens: -1 } },
      billing: { tokenPrices: { longContext: { maxPromptTokens: Infinity } } } },
    { id: "native", capabilities: { limits: { max_context_window_tokens: 1050000, max_output_tokens: 128000 } },
      billing: { token_prices: {
        default: { max_prompt_tokens: 272000, input_price: 1000 },
        long_context: { max_prompt_tokens: 1050000, input_price: 2000, privateKey: "never-expose" },
      } } },
    { id: "native-explicit", supportedContextTiers: ["default"], billing: { token_prices: { long_context: {} } } },
  ] }, []);
  assert.ok(result.kind === "models");
  assert.deepEqual(result.rows, [
    { id: "tiered", name: "tiered", contextWindowTokens: 1100000,
      contextTiers: [{ id: "default", maxPromptTokens: 200000 }, { id: "long_context", maxPromptTokens: 1000000 }] },
    { id: "provider", name: "provider", contextTiers: [{ id: "default" }, { id: "long_context" }] },
    { id: "legacy", name: "legacy", contextWindowTokens: 128000 },
    { id: "explicit", name: "explicit", contextTiers: [{ id: "default" }] },
    { id: "malformed", name: "malformed", contextTiers: [{ id: "long_context" }] },
    { id: "native", name: "native", contextWindowTokens: 1050000, contextTiers: [
      { id: "default", maxPromptTokens: 272000, contextWindowTokens: 400000 },
      { id: "long_context", maxPromptTokens: 1050000, contextWindowTokens: 1050000 },
    ] },
    { id: "native-explicit", name: "native-explicit", contextTiers: [{ id: "default" }] },
  ]);
  assert.equal(inspectionSnapshotSchema.safeParse(result).success, true);
});

test("MCP and skill projections whitelist metadata, redact details and remain bounded", () => {
  const mcp = projectInspection("mcp", { servers: [
    { name: "github", displayName: "GitHub", enabled: true, source: "builtin", live: { status: "connected", toolsLoaded: true },
      env: { KEY: "PRIVATE_ENV" }, command: "PRIVATE_COMMAND", url: "PRIVATE_URL", headers: { authorization: "PRIVATE_AUTH" } },
    { name: "disabled", enabled: false, live: { status: "error", error: "Failure: fixture-secret" } },
  ] }, ["fixture-secret"]);
  assert.equal(inspectionSnapshotSchema.safeParse(mcp).success, true);
  assert.doesNotMatch(JSON.stringify(mcp), /PRIVATE_|fixture-secret/);
  if (mcp.kind !== "mcp") throw new Error("Wrong kind");
  assert.equal(mcp.rows[0]?.status, "connected");
  assert.equal(mcp.rows[1]?.enabled, false);
  const skills = projectInspection("skills", { skills: Array.from({ length: 150 }, (_, index) => ({
    name: `skill-${index}`, description: "Description ".repeat(1000), source: "plugin", pluginName: "fixture",
    enabled: index % 2 === 0, userInvocable: true, commandName: `fixture:skill-${index}`,
    path: "PRIVATE_PATH", content: "PRIVATE_SKILL_BODY", permissions: "PRIVATE_PERMISSIONS",
  })) });
  assert.equal(inspectionSnapshotSchema.safeParse(skills).success, true);
  assert.ok(skills.rows.length <= 128);
  assert.ok(Buffer.byteLength(JSON.stringify(skills)) <= 96 * 1024);
  assert.equal(skills.truncated, true);
  assert.doesNotMatch(JSON.stringify(skills), /PRIVATE_/);
  assert.throws(() => projectInspection("mcp", { servers: [{}] }), /Invalid/);
  assert.throws(() => projectInspection("skills", {}), /Missing/);
});

test("LSP inventory preserves disabled entries and configuration errors without copying launch scripts", () => {
  const active = { id: "typescript", fileExtensions: { ".ts": "typescript", ".tsx": "typescript" }, disabled: false,
    sourcePlugin: "languages", launchDescription: "PRIVATE_COMMAND" };
  const disabled = { id: "python", fileExtensions: { ".py": "python" }, disabled: true };
  const snapshot = projectInspection("lsp", { configs: [active], userServers: [active, disabled], pluginServers: [active],
    projectServers: [], userDisabledServers: ["python"], projectProblems: [], warnings: [], pluginWarnings: [],
    userConfigError: "PRIVATE_CONFIGURATION_ERROR" });
  assert.equal(inspectionSnapshotSchema.safeParse(snapshot).success, true);
  if (snapshot.kind !== "lsp") throw new Error("Wrong kind");
  assert.equal(snapshot.total, 2);
  assert.equal(snapshot.rows.find(row => row.name === "python")?.enabled, false);
  assert.deepEqual(snapshot.rows[0]?.languages, ["typescript"]);
  assert.ok(snapshot.notice);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_/);
  const bounded = projectInspection("lsp", { configs: [{ ...active,
    fileExtensions: Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`.ext${index}`, `language${index}`])),
  }], userServers: [], pluginServers: [], projectServers: [], userDisabledServers: [], projectProblems: [], warnings: [], pluginWarnings: [] });
  assert.equal(inspectionSnapshotSchema.safeParse(bounded).success, true);
  if (bounded.kind !== "lsp") throw new Error("Wrong kind");
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.rows[0]?.extensions.length, 32);
  assert.equal(bounded.rows[0]?.languages.length, 32);
});

test("environment readers use observational APIs without starting MCP/LSP servers or invoking skills", async () => {
  const calls: string[] = [];
  const rpc = {
    mcp: {
      listConfigured: async () => { calls.push("mcp"); return { servers: [] }; },
      list: () => assert.fail("MCP list may start servers"),
      listTools: () => assert.fail("Must not issue live MCP requests"),
    },
    lsp: {
      list: async (options: Record<string, never>) => {
        assert.deepEqual(options, {}); calls.push("lsp");
        return { configs: [], userServers: [], projectServers: [], pluginServers: [], userDisabledServers: [],
          projectProblems: [], warnings: [], pluginWarnings: [] };
      },
      start: () => assert.fail("Must not start language servers"),
      diagnose: () => assert.fail("Must not probe language servers"),
    },
    skills: {
      list: async () => { calls.push("skills"); return { skills: [] }; },
      ensureLoaded: () => assert.fail("Must not activate skills"),
      reload: () => assert.fail("Must not reload skills"),
    },
  };
  const reads = createInspectionReads({ rpc });
  assert.deepEqual(reads.kinds, ["mcp", "lsp", "skills"]);
  assert.equal(calls.length, 0);
  for (const kind of reads.kinds) {
    const result = await new Promise<InspectionResult>(resolve => reads.read({
      type: "session-inspection-request", requestId: randomUUID(), sessionId: "session", generation: "one", kind,
    }, resolve));
    assert.equal(result.status, "ok");
  }
  assert.deepEqual(calls, ["mcp", "lsp", "skills"]);
  reads.close();
  assert.deepEqual(createInspectionReads({ rpc: {} }).kinds, []);
});
