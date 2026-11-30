import test from "node:test";
import assert from "node:assert/strict";
import { slashName, inputOptions } from "../../web/src/features/composer/controller.ts";
import { modelReasoningOptions, inputCapabilities, dispatchSlash, validateInput } from "../../extensions/copilot/input.mjs";

const builtin = (name, extra = {}) => ({ name, description: `${name} command`, kind: "builtin",
  allowDuringAgentExecution: true, ...extra });

test("/user reports signed-in accounts and switches only an eligible live account by exact ID", async () => {
  const base = { accountId: "a", login: "alice", host: "github.com", active: true, supportsInference: true };
  const rows = [base, { ...base, accountId: "b:2", login: "bob", label: "Work", active: false },
    { ...base, accountId: "c", active: false, switchable: false, statusMessage: "Policy disabled" },
    { ...base, accountId: "d", active: false, supportsInference: false }];
  const calls = [];
  const accounts = { getActive: async () => ({ account: { ...base, login: "from-get-active" }, authInfo: { token: "private" } }),
    list: async () => rows, switchActive: async params => { calls.push(params); } };
  const session = { rpc: { accounts } }, caps = await inputCapabilities(session);
  const dispatch = (input, signal) => dispatchSlash(session, validateInput({ kind: "slash", text: `/user ${input}` }, caps), caps, "idle", signal);
  assert.match(caps.slashCommands.find(c => c.name === "user").usage, /switch/);
  assert.match((await dispatch("")).output, /from-get-active/);
  delete accounts.getActive;
  assert.match((await dispatch("")).output, /alice/);
  assert.match((await dispatch("list")).output, /bob · github.com · Work — inactive, switchable — b:2/);
  assert.match((await dispatch("switch a")).output, /Already signed in as alice/);
  assert.deepEqual(await dispatch("SWITCH b:2"), { status: "completed", output: "Switched active account to bob · github.com · Work" });
  await assert.rejects(dispatch("switch B:2"), /Account not found/);
  await assert.rejects(dispatch("switch c"), /Policy disabled/);
  await assert.rejects(dispatch("switch d"), /cannot be selected/);
  for (const input of ["switch", "login", "switch a\nb", `switch ${"a".repeat(257)}`]) await assert.rejects(dispatch(input), /Use \/user/);
  await assert.rejects(dispatch("switch b:2", AbortSignal.abort()), /abort/i);
  accounts.list = async () => ({ accounts: rows });
  await assert.rejects(dispatch("switch b:2"), /Missing accounts list/);
  delete accounts.switchActive;
  assert.equal((await inputCapabilities(session)).slashCommands.find(c => c.name === "user").usage, "/user [list]");
  await assert.rejects(dispatch("switch b:2"), /switching is unavailable/);
  assert.deepEqual(calls, [{ accountId: "b:2" }]);
});

for (const name of ["restart", "exit"]) test(`${name} uses the native lifecycle route without creating a prompt or claiming completion`, async () => {
  const calls = [];
  let isRemote = false;
  let error;
  const session = { sessionId: "local-session", rpc: { metadata: { snapshot: async () => ({ sessionId: "local-session", isRemote }) }, commands: {
    list: async options => {
      assert.equal(options.includeClientCommands, false);
      return { commands: [] };
    },
    invoke: () => assert.fail("Restart must be handled by the CLI host"),
    enqueue: async command => { assert.equal(name, "restart"); calls.push(command); return { queued: !error }; },
    execute: () => assert.fail("Lifecycle commands must not use client command execution"),
  } }, send: () => assert.fail("Restart must never be an agent prompt") };
  const closeHost = async () => { assert.equal(name, "exit"); calls.push("close"); if (error) throw new Error(error); };
  const caps = await inputCapabilities(session, 100, closeHost);
  assert.ok(caps.slashCommands.some(command => command.name === name));
  const parsed = validateInput({ kind: "slash", text: `/${name}${name === "exit" ? " --all-sessions" : ""}` }, caps);
  const dispatch = (value = parsed) => dispatchSlash(session, value, caps, "running", undefined, undefined, closeHost);
  assert.equal((await dispatch()).status, "accepted");
  assert.deepEqual(calls, name === "exit" ? ["close"] : [{ command: "/restart" }]);
  await assert.rejects(dispatch({ ...parsed, input: "--anything" }));
  error = "Native close rejected";
  await assert.rejects(dispatch(), name === "exit" ? /Native close rejected/ : /did not queue/);
  isRemote = true;
  await assert.rejects(dispatch(), /unavailable/);
  assert.equal(calls.length, 2);
  assert.ok(!(await inputCapabilities(session, 100, closeHost)).slashCommands.some(command => command.name === name));
});

for (const name of ["restart", "exit"]) test(`${name} cannot execute after cancellation or without a local binding`, async () => {
  let resolveList;
  const abort = new AbortController();
  const session = { sessionId: "local-session", rpc: { metadata: {
    snapshot: () => new Promise(resolve => { resolveList = resolve; }),
  }, commands: {
    enqueue: () => assert.fail("Cancelled restart reached the host"),
  } } };
  const closeHost = () => assert.fail("Cancelled close reached the host");
  const result = dispatchSlash(session, { name, input: name === "exit" ? "--all-sessions" : "" }, {}, "idle", abort.signal, undefined, closeHost);
  abort.abort(new Error("delivery deadline"));
  resolveList({ sessionId: "local-session", isRemote: false });
  await assert.rejects(result, /delivery deadline/);
  const caps = await inputCapabilities({ sessionId: "local-session", rpc: { commands: {
    list: async () => ({ commands: [builtin("restart")] }), invoke: async () => ({ kind: "completed" }), enqueue: async () => ({ queued: true }),
  }, metadata: { snapshot: async () => ({ sessionId: "another-session", isRemote: false }) } } }, 100, closeHost);
  assert.ok(!caps.slashCommands.some(command => command.name === name));
});

test("native close requires explicit process scope and a supported host binding without falling back to enqueue", async () => {
  const session = { sessionId: "local-session", rpc: { metadata: { snapshot: async () => ({ sessionId: "local-session", isRemote: false }) }, commands: {
    execute: () => assert.fail("Close must never execute a client command"),
    enqueue: () => assert.fail("Unconfirmed close must never be resubmitted"),
  } } };
  await assert.rejects(dispatchSlash(session, { name: "exit", input: "" }, {}, "running"), /all sessions/);
  await assert.rejects(dispatchSlash(session, { name: "exit", input: "--all-sessions" }, {}, "running"), /unavailable/);
});

test("native command discovery is bounded, capability-driven and excludes local-only commands", async () => {
  const session = { rpc: { commands: {
    list: async options => {
      assert.deepEqual(options, { includeBuiltins: true, includeSkills: false, includeClientCommands: false });
      return { commands: [
        builtin("compact", { input: { hint: "focus instructions" } }),
        builtin("every", { aliases: ["loop", "allow-all"] }), builtin("after"),
        builtin("context"), builtin("model"), builtin("allow-all"), builtin("clear"),
        builtin("usage", { kind: "client" }), builtin("env", { description: 123 }),
      ] };
    }, invoke: async () => ({ kind: "completed" }),
  } } };
  const capabilities = await inputCapabilities(session);
  assert.deepEqual(capabilities.slashCommands.map(entry => entry.name), ["help", "status", "compact", "every", "loop", "after"]);
  assert.deepEqual(validateInput({ kind: "slash", text: "/EVERY 5m check\nresults" }, capabilities),
    { name: "every", input: "5m check\nresults" });
  for (const list of [async () => { throw new Error("unsupported"); }, () => new Promise(() => {})]) {
    const limited = await inputCapabilities({ rpc: { commands: { list, invoke: session.rpc.commands.invoke } } }, 5);
    assert.deepEqual(limited.slashCommands.map(entry => entry.name), ["help", "status"]);
  }
});

test("native slash dispatch preserves multiline input, aliases and typed result output without prompts", async () => {
  const calls = [];
  let result = { kind: "completed", message: "Scheduled." };
  const session = { rpc: { commands: {
    list: async () => ({ commands: [builtin("every", { aliases: ["loop"] }), builtin("context"), builtin("session")] }),
    invoke: async request => { calls.push(request); return result; },
  } }, send: () => assert.fail("Slash commands must not be sent as prompts") };
  const caps = await inputCapabilities(session);
  assert.deepEqual(await dispatchSlash(session, { name: "loop", input: "5m check\nresults" }, caps, "running"),
    { status: "completed", output: "Scheduled." });
  assert.deepEqual(calls, [{ name: "every", input: "5m check\nresults" }]);
  result = { kind: "text", text: "x".repeat(9000) };
  assert.equal((await dispatchSlash(session, { name: "session", input: "" }, caps, "running")).output.length, 8192);
  result = { kind: "select-subcommand", title: "Session", options: [{ name: "info", description: "Details" }] };
  assert.match((await dispatchSlash(session, { name: "session", input: "" }, caps, "running")).output, /\/session info - Details/);
  result = { kind: "add-timeline-entry", entry: { text: "Saved." } };
  assert.equal((await dispatchSlash(session, { name: "session", input: "" }, caps, "running")).output, "Saved.");
  result = { kind: "agent-prompt", prompt: "Do not synthesize", displayPrompt: "/session" };
  await assert.rejects(dispatchSlash(session, { name: "session", input: "" }, caps, "running"), /local Copilot terminal/);
});

test("compact checks authoritative busy state and revalidates availability before invoking", async () => {
  const calls = [];
  let processing = true;
  let commands = [builtin("compact", { allowDuringAgentExecution: false })];
  const session = { rpc: { metadata: { isProcessing: async () => ({ processing }) }, commands: {
    list: async () => ({ commands }), invoke: async request => { calls.push(request); return { kind: "completed" }; },
  } } };
  const caps = await inputCapabilities(session);
  const parsed = { name: "compact", input: "Keep API contracts\nand unresolved work" };
  await assert.rejects(dispatchSlash(session, parsed, caps, "idle"), /requires an idle session/);
  assert.equal(calls.length, 0);
  processing = false;
  await dispatchSlash(session, parsed, caps, "running");
  assert.deepEqual(calls, [parsed]);
  commands = [];
  await assert.rejects(dispatchSlash(session, parsed, caps, "idle"), /no longer available/);
  assert.equal(calls.length, 1);
});

test("timed-out discovery cannot later invoke a mutating command", async () => {
  let resolveList;
  const controller = new AbortController();
  const session = { rpc: { commands: {
    list: () => new Promise(resolve => { resolveList = resolve; }),
    invoke: () => assert.fail("Expired command was invoked"),
  } } };
  const pending = dispatchSlash(session, { name: "every", input: "5m check" }, {}, "running", controller.signal);
  controller.abort(new Error("delivery deadline"));
  resolveList({ commands: [builtin("every")] });
  await assert.rejects(pending, /delivery deadline/);
});

test("schedule listing and stopping use the native registry without rescheduling", async () => {
  const stops = [];
  const session = { rpc: {
    commands: { list: async () => ({ commands: [builtin("every", { aliases: ["loop"] }), builtin("after")] }),
      invoke: () => assert.fail("Do not invoke or recreate a schedule for list/stop") },
    schedule: { list: async () => ({ entries: [{ id: 7, prompt: "Check tests", recurring: true, selfPaced: true }] }),
      stop: async ({ id }) => { stops.push(id); return id === 7 ? { entry: { id } } : {}; } },
  } };
  const caps = await inputCapabilities(session);
  assert.match((await dispatchSlash(session, { name: "after", input: "" }, caps, "running")).output, /#7 Every \(self-paced\)\nCheck tests/);
  assert.equal((await dispatchSlash(session, { name: "loop", input: "stop 7" }, caps, "running")).output, "Stopped schedule #7.");
  assert.equal((await dispatchSlash(session, { name: "every", input: "stop 8" }, caps, "running")).output, "Schedule #8 is not active.");
  await assert.rejects(dispatchSlash(session, { name: "every", input: "stop 0" }, caps, "running"), /stop <id>/);
  assert.deepEqual(stops, [7, 8]);
  session.rpc.schedule.list = async () => ({ entries: [] });
  assert.equal((await dispatchSlash(session, { name: "every", input: "" }, caps, "running")).output, "No active schedules.");
});

test("model controls stay advertised internally but never appear in composer commands or help", async () => {
  const session = { rpc: { model: { getCurrent: async () => ({ modelId: "test" }), list: async () => ({ list: [] }) } } };
  const input = await inputCapabilities(session);
  assert.ok(input.slashCommands.some(command => command.name === "model"));
  assert.deepEqual(inputOptions({ capabilities: { input } }).commands.map(command => command.name), ["help", "status"]);
  const help = await dispatchSlash(session, { name: "help", input: "" }, input, "idle");
  assert.doesNotMatch(help.output, /\/models?\b/);
});

test("context commands are removed even from a legacy advertised catalogue", async () => {
  const input = { modes: ["immediate"], defaultMode: "immediate",
    slashCommands: [{ name: "context", description: "Old context command", usage: "/context" }] };
  assert.deepEqual(inputOptions({ capabilities: { input } }).commands, []);
  assert.throws(() => validateInput({ kind: "slash", text: "/CONTEXT" }, input), /Usage > Context window/);
  const session = { rpc: { commands: { list: async () => ({ commands: [builtin("context")] }),
    invoke: () => assert.fail("Context details must not execute a command") } } };
  await assert.rejects(dispatchSlash(session, { name: "context", input: "" }, input, "idle"), /Unsupported/);
});

test("model reasoning accepts native session catalog and public model projections without inventing levels", () => {
  assert.deepEqual(modelReasoningOptions({ capabilities: { supports: { reasoning_effort: ["low", "high", "high", "invalid value", 4] } } }),
    { supportedReasoningEfforts: ["low", "high"] });
  assert.deepEqual(modelReasoningOptions({ supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" }),
    { supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" });
  assert.deepEqual(modelReasoningOptions({ capabilities: { supports: { reasoning_effort: true } } }), {});
  assert.deepEqual(modelReasoningOptions({ supportedReasoningEfforts: ["low"], defaultReasoningEffort: "high" }),
    { supportedReasoningEfforts: ["low"] });
});

test("slash commands are classified only at the start of input without interpreting arguments", () => {
  assert.equal(slashName("/help"), "help");
  assert.equal(slashName("/HELP"), "help");
  assert.equal(slashName(" \n/model gpt-name"), "model");
  assert.equal(slashName("/rename new title\nsecond line"), "rename");
  assert.equal(slashName("/"), "");
  assert.equal(slashName("Describe /help and /model"), null);
  assert.equal(slashName(""), null);
  assert.equal(slashName("!echo local shell"), null);
});

test("input presentation follows advertised capabilities and keeps legacy sessions explicit", () => {
  const input = { modes: ["auto", "enqueue"], defaultMode: "auto", slashCommands: [{ name: "help", description: "Help", usage: "/help" }] };
  assert.deepEqual(inputOptions({ capabilities: { input } }).modes.map((mode) => mode.value), ["auto", "enqueue"]);
  assert.deepEqual(inputOptions({ capabilities: {} }).commands, []);
});

test("Web defaults to native immediate delivery even when older extensions advertise auto", () => {
  const options = inputOptions({ adapter: "extension", activity: "running", capabilities: {
    input: { modes: ["auto", "enqueue", "immediate"], defaultMode: "auto", slashCommands: [] },
  } });
  assert.equal(options.defaultMode, "immediate");
  assert.deepEqual(options.modes.map((mode) => mode.value), ["immediate", "enqueue"]);
  const limited = inputOptions({ capabilities: { input: { modes: ["auto"], defaultMode: "auto", slashCommands: [] } } });
  assert.equal(limited.defaultMode, "auto");
});
