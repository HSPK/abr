import test from "node:test";
import assert from "node:assert/strict";
import { cleanText, filterSessions, filterMachines, summarize, primarySessions, SessionInventory, projectTimeline, messageText, isUserMessage, mergeToolView, sessionStatus, sessionIndicator, groupSessionProjects, reorderProjectIds, moveProjectId, reorderSessionIds, moveSessionId } from "../../web/src/domain/model.ts";
import { projectChoices } from "../../web/src/domain/project-groups.ts";
import { sortByHistory } from "../../web/src/domain/session-recency.ts";
import { OrderedWindow } from "../../web/src/features/timeline/state.ts";

const session = (id, changes = {}) => ({
  id, title: id, nativeSessionId: id, machineId: "machine-a", generation: "g", cwd: "/workspace/payments",
  adapter: "extension", pid: 100, connected: true, activity: "idle",
  capabilities: { read: true, prompt: true, terminal: false, interrupt: true }, ...changes,
});
const entry = (sequence, type = "assistant.message") => ({ sequence, event: { type, data: { content: `event ${sequence}` } } });

test("history age partitions the seven-day boundary without treating heartbeats or missing history as updates", t => {
  const now = Date.parse("2026-03-10T12:00:00Z"), cutoff = now - 7 * 86400000;
  t.mock.method(Date, "now", () => now);
  const inventory = new SessionInventory([
    session("boundary", { historyUpdatedAt: new Date(cutoff).toISOString() }),
    session("earlier", { historyUpdatedAt: new Date(cutoff - 1).toISOString(), updatedAt: new Date(now).toISOString() }),
    session("unknown", { updatedAt: new Date(now).toISOString() }),
  ]);
  assert.deepEqual(inventory.filter({ age: "recent" }).map(s => s.id), ["boundary"]);
  assert.deepEqual(inventory.filter({ age: "older" }).map(s => s.id), ["earlier"]);
  assert.equal(inventory.filter().length, 3);
});

test("recent sort ranks equivalent timestamps by ID and puts missing history last", () => {
  const rows = [session("unknown"), session("b", { historyUpdatedAt: "2026-02-02T01:00:00+01:00" }),
    session("new", { historyUpdatedAt: "2026-02-02T00:01:00Z" }), session("a", { historyUpdatedAt: "2026-02-02T00:00:00Z" })];
  assert.deepEqual(sortByHistory(rows).map(s => s.id), ["new", "a", "b", "unknown"]);
});

test("starred-only filtering composes with status, machine and tags without including unstarred project peers", () => {
  const entries = [
    session("starred-working", { starred: true, activity: "running", tags: ["work"] }),
    session("project-peer", { activity: "running", tags: ["work"] }),
    session("starred-idle", { starred: true, tags: ["work"] }),
    session("starred-other", { starred: true, machineId: "machine-b", activity: "running", tags: ["other"] }),
  ];
  const inventory = new SessionInventory(entries);
  assert.deepEqual(inventory.filter({ starredOnly: true }).map(item => item.id), ["starred-idle", "starred-other", "starred-working"]);
  const filters = { starredOnly: true, status: "working", machine: "machine-a", tag: "work" };
  assert.deepEqual(inventory.filter(filters).map(item => item.id), ["starred-working"]);
  assert.deepEqual(filterSessions(entries, filters).map(item => item.id), ["starred-working"]);
  assert.equal(inventory.filter({ starredOnly: false }).length, entries.length);
});

test("custom project order controls project sequence while starred sessions lead only their own section", () => {
  const a = session("a", { cwd: "/alpha" }), z = session("z", { cwd: "/zeta" });
  const star = session("star", { cwd: "/zeta/", starred: true });
  const other = session("other", { cwd: "/zeta", machineId: "other-machine" });
  const zetaId = JSON.stringify([z.machineId, z.cwd]), otherId = JSON.stringify([other.machineId, other.cwd]);
  const alphaId = JSON.stringify([a.machineId, a.cwd]);
  const groups = [...groupSessionProjects([a, z, star, other], [zetaId, otherId]).values()];
  assert.deepEqual(groups.map(group => group.id), [zetaId, otherId, alphaId]);
  assert.deepEqual(groups[0].sessions.map(item => item.id), ["star", "z"]);
  assert.equal(groups[1].sessions[0], other);
  assert.equal(groups[2].sessions[0], a);
  assert.equal(z.starred, undefined);
  assert.deepEqual(reorderProjectIds(["a", "c", "d"], ["a", "b", "c", "d"], "d", "a", "before"), ["d", "b", "a", "c"]);
  assert.deepEqual(reorderProjectIds(["a", "c", "d"], [], "a", "d", "after"), ["c", "d", "a"]);
  assert.deepEqual(moveProjectId(["a", "b", "c"], [], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moveProjectId(["a", "b", "c"], [], "b", 1), ["a", "c", "b"]);
  assert.deepEqual(moveProjectId(["a", "b", "c"], ["a", "b", "c"], "a", -1), ["a", "b", "c"]);
});

test("custom session order reorders strictly within starred and unstarred sections of a project", () => {
  const s1 = session("s1", { title: "Alpha Star", starred: true });
  const s2 = session("s2", { title: "Beta Star", starred: true });
  const u1 = session("u1", { title: "Alpha Plain" });
  const u2 = session("u2", { title: "Beta Plain" });
  const u3 = session("u3", { title: "Gamma Plain" });
  // Even if sessionOrder places an unstarred session before a starred session, starred always stay on top.
  const groups = [...groupSessionProjects([s1, s2, u1, u2, u3], [], ["u3", "s2", "u1", "s1", "u2"]).values()];
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].sessions.map(item => item.id), ["s2", "s1", "u3", "u1", "u2"]);
  assert.deepEqual(reorderSessionIds(["u1", "u2", "u3"], ["s1", "u1", "u2", "u3"], "u3", "u1", "before"), ["s1", "u3", "u1", "u2"]);
  assert.deepEqual(moveSessionId(["u1", "u2", "u3"], ["s1"], "u2", -1), ["s1", "u2", "u1", "u3"]);
  assert.deepEqual(moveSessionId(["s1", "s2"], ["s1", "s2"], "s1", 1), ["s2", "s1"]);
});

test("projects keep folder names even when they collide, without merging paths or machines", () => {
  const first = session("first", { cwd: "/home/dev/projects/rl-bridge", machineName: "one" });
  const second = session("second", { cwd: "/home/dev/work/code/rl-bridge", machineName: "one" });
  const same = session("same", { cwd: first.cwd + "/", machineName: "one" });
  const groups = [...groupSessionProjects([first, second, same]).values()];
  assert.deepEqual(groups.map(group => group.label), ["rl-bridge", "rl-bridge"]);
  assert.equal(groups[0].sessions[0], first);
  assert.equal(groups[0].sessions[1], same);
  assert.equal(groups[0].path, first.cwd);
  const hosts = [...groupSessionProjects([first, { ...first, id: "other", machineId: "other-machine" }]).values()];
  assert.equal(hosts.length, 2);
  assert.deepEqual(hosts.map(group => group.label), ["rl-bridge", "rl-bridge"]);
  const drives = [...groupSessionProjects([session("c", { cwd: "C:\\work\\repo" }), session("d", { cwd: "D:\\work\\repo" })]).values()];
  assert.deepEqual(drives.map(group => group.label), ["repo", "repo"]);
});

test("project choices sort unique paths and disambiguate aliases without reading session ranks", () => {
  const first = session("first", { machineName: "Desk", cwd: "/a/work/", projectAlias: "repo2" });
  const options = projectChoices([
    session("ten", { machineName: "Desk", cwd: "/repo10" }),
    session("empty", { cwd: "" }),
    session("same-name", { machineName: "Desk", cwd: "/b/repo2" }),
    { ...first, machineId: "machine-b" }, first,
    { ...first, cwd: "/a/work", projectAlias: "ignored", get starred() { assert.fail("session ranking is unnecessary"); } },
  ]);
  assert.deepEqual(options.map(o => [o.label, o.group, o.cwd, o.detail]), [
    ["repo2", "Desk · machine-a", "/a/work/", "/a/work/"],
    ["repo2", "Desk · machine-b", "/a/work/", undefined],
    ["repo2", "Desk · machine-a", "/b/repo2", "/b/repo2"],
    ["repo10", "Desk · machine-a", "/repo10", undefined],
  ]);
  assert.equal(options[0].value, JSON.stringify(["machine-a", "/a/work"]));
  assert.equal(options[0].hint, first.cwd);
});

test("project aliases preserve exact grouping and sorting while search accepts aliases and original identities", () => {
  const first = session("first", { projectAlias: "Build <box>", machineName: "Desk" });
  const same = session("same", { cwd: first.cwd + "/", projectAlias: first.projectAlias });
  const other = session("other", { machineId: "machine-b", projectAlias: "Review" });
  const groups = [...groupSessionProjects([first, same, other]).values()];
  assert.deepEqual(groups.map(group => group.label), ["Build <box>", "Review"]);
  assert.equal(groups[0].path, first.cwd);
  assert.deepEqual(groups[0].sessions, [first, same]);
  const machine = { id: first.machineId, hostname: "long-original-host", alias: "Desk", connected: true };
  const inventory = new SessionInventory([first, other], [machine]);
  for (const query of ["Build <box>", "Desk", "long-original-host"]) {
    assert.deepEqual(inventory.filter({ query }).map(item => item.id), ["first"]);
  }
  assert.equal(inventory.filter({ query: "/workspace/payments" }).length, 2);
  for (const query of ["Desk", "long-original-host", "machine-a"]) assert.deepEqual(filterMachines([machine], { query }), [machine]);
  assert.equal(first.cwd, "/workspace/payments");
});

test("session indicators distinguish activity and drafts while prioritizing human intervention", () => {
  const working = { status: "Working", statusTone: "active", draftState: "" };
  assert.deepEqual(sessionIndicator(working), { state: "working", label: "Working" });
  assert.deepEqual(sessionIndicator({ ...working, status: "Waiting", statusTone: "waiting" }), { state: "waiting", label: "Waiting" });
  assert.deepEqual(sessionIndicator({ ...working, status: "Idle", statusTone: "idle" }), { state: "idle", label: "Idle" });
  assert.deepEqual(sessionIndicator({ ...working, draftState: "draft" }), { state: "draft", label: "Draft" });
  assert.deepEqual(sessionIndicator({ ...working, status: "Input required", statusTone: "warn", draftState: "draft" }), { state: "attention", label: "Input required" });
  assert.deepEqual(sessionIndicator({ ...working, status: "Offline", statusTone: "offline" }), { state: "offline", label: "Offline" });
  assert.deepEqual(sessionIndicator({ ...working, status: "Unknown", statusTone: "unknown" }), { state: "unknown", label: "Unknown" });
  assert.deepEqual(sessionIndicator({ ...working, status: "Completed (unread)", statusTone: "unread", draftState: "draft" }),
    { state: "unread", label: "Completed (unread)" });
});

test("orange completion status requires an unread completed reply and never overrides active work or attention", () => {
  const completed = session("completed", { unread: true, lastResponse: { id: "reply", completed: true } });
  assert.deepEqual(sessionStatus(completed), { label: "Completed (unread)", tone: "unread" });
  assert.equal(sessionStatus({ ...completed, activity: "unknown" }).tone, "unread");
  assert.equal(sessionStatus({ ...completed, unread: false }).tone, "idle");
  assert.equal(sessionStatus({ ...completed, lastResponse: { id: "reply", completed: false } }).tone, "idle");
  assert.equal(sessionStatus({ ...completed, activity: "running" }).tone, "active");
  assert.deepEqual(sessionStatus({ ...completed, activity: "waiting" }), { label: "Waiting", tone: "waiting" });
  assert.equal(sessionStatus({ ...completed, pendingInteractions: 1 }).tone, "warn");
  assert.equal(sessionStatus({ ...completed, activity: "waiting_permission" }).tone, "warn");
  assert.equal(sessionStatus({ ...completed, connected: false }).tone, "offline");
});

test("connected unknown activity displays idle without overriding attention or recorded activity", () => {
  const connected = session("connected", { activity: "unknown" });
  assert.deepEqual(sessionStatus(connected), { label: "Idle", tone: "idle" });
  assert.equal(connected.activity, "unknown");
  assert.deepEqual(sessionStatus({ ...connected, connected: false }), { label: "Offline", tone: "offline" });
  assert.deepEqual(sessionStatus({ ...connected, pendingInteractions: 1 }), { label: "Input required", tone: "warn" });
  assert.deepEqual(sessionStatus({ ...connected, activity: "running" }), { label: "Working", tone: "active" });
  assert.deepEqual(sessionStatus({ ...connected, activity: "waiting" }), { label: "Waiting", tone: "waiting" });
  assert.deepEqual(sessionStatus({ ...connected, activity: "waiting_permission" }), { label: "Approval required", tone: "warn" });
});

test("manual unread can mark an idle session without inventing a completed reply", () => {
  const manual = session("manual", { unread: true, manualUnread: true });
  assert.deepEqual(sessionStatus(manual), { label: "Unread", tone: "unread" });
  assert.equal(sessionStatus({ ...manual, activity: "running" }).tone, "active");
  assert.equal(sessionStatus({ ...manual, pendingInteractions: 1 }).tone, "warn");
});

test("offline missing-directory entries leave counts and search without hiding their machine or canonical identity", () => {
  const old = session("old", { cwd: "/closed-workspace", connected: false, nativeDirectory: "missing", processState: "present" });
  const live = session("live", { nativeDirectory: "present" });
  const archived = session("archived", { connected: false, nativeDirectory: "present" });
  const sessions = [old, live, archived];
  const inventory = new SessionInventory(sessions);
  assert.deepEqual(inventory.view().sessions.map(s => s.id), ["archived", "live"]);
  assert.equal(inventory.view().counts.total, 2);
  assert.equal(inventory.machineGroups[0].sessions, 2);
  assert.deepEqual(inventory.filter({ query: "old" }), []);
  assert.equal(inventory.view(true).counts.total, 2);
  assert.equal(sessions[0], old);
  assert.equal(new SessionInventory([old, { ...live, connected: false }]).view().counts.total, 1);
  const empty = new SessionInventory([old], [{ id: old.machineId, connected: true }]);
  assert.equal(empty.view().counts.total, 0);
  assert.equal(empty.machineGroups.length, 1);
  assert.equal(empty.machineGroups[0].connected, true);
  assert.equal(empty.machineGroups[0].sessions, 0);
  const gone = session("gone", { connected: false, pid: 999, processState: "missing" });
  assert.equal(new SessionInventory([gone, live]).view().counts.total, 1);
  assert.equal(new SessionInventory([{ ...gone, processState: "unknown" }, live]).view().counts.total, 2);
});

test("hidden sessions do not allocate search entries or read discarded search metadata", () => {
  const missing = session("missing", { machineId: "hidden-machine", connected: false, nativeDirectory: "missing" });
  const gone = session("gone", { connected: false, pid: 999, processState: "missing" });
  let titleReads = 0;
  for (const hidden of [missing, gone]) Object.defineProperty(hidden, "title", {
    enumerable: true, get() { titleReads++; return "Retained offline title"; },
  });
  const live = session("live"), archive = session("archive", { connected: false, nativeDirectory: "present" });
  const inventory = new SessionInventory([missing, live, gone, archive], [{ id: "hidden-machine", connected: true }]);
  assert.equal(titleReads, 0);
  assert.deepEqual(inventory.filter({ query: "Retained offline title" }), []);
  assert.equal(titleReads, 0);
  assert.deepEqual(inventory.view(true).sessions, [archive, live]);
  assert.equal(inventory.machineById.get("hidden-machine").connected, true);
  assert.equal(inventory.machineById.get("hidden-machine").sessions, 0);
});

test("project group order is natural name order, independent of session activity and insertion order", () => {
  const items = [
    session("working", { cwd: "/work/zebra", activity: "running" }),
    session("idle", { cwd: "/work/alpha", activity: "idle" }),
    session("two", { cwd: "/work/project2" }),
    session("ten", { cwd: "/work/project10" }),
  ];
  const names = entries => [...groupSessionProjects(entries).values()].map(group => group.label);
  assert.deepEqual(names(items), ["alpha", "project2", "project10", "zebra"]);
  assert.deepEqual(names([...items].reverse()), names(items));
});

test("machine inventory counts primary observations without inferring daemon connectivity", () => {
  const inventory = [
    session("sdk"), session("terminal", { adapter: "herdr" }),
    session("archive", { connected: false }),
    session("other", { machineId: "machine-b", connected: false }),
  ];
  assert.deepEqual(new SessionInventory(inventory).machineGroups, [
    { id: "machine-a", sessions: 2, connectedSessions: 1, connected: false },
    { id: "machine-b", sessions: 1, connectedSessions: 0, connected: false },
  ]);
  assert.equal(inventory.length, 4);
});

test("legacy terminal snapshots are not presented as conversation messages", () => {
  assert.deepEqual(projectTimeline([entry(1, "terminal.snapshot")]), []);
});

test("timeline messages normalize public text once and replace stale projections without reading hidden bodies", () => {
  for (const [type, content, metadata, expected] of [
    ["assistant.message", [{ type: "text", text: "Public " }, { type: "reasoning", text: "private" },
      { type: "output_text", text: { value: "answer" } }], {}, "Public answer"],
    ["user.message", "Before\n\u4e2d\u6587", {}, "Before\n\u4e2d\u6587"],
    ["user.message", "", { attachments: [{ type: "file" }] }, "1 attachment"],
    ["assistant.message", " \n", {}, undefined],
    ["assistant.message", "private", { phase: "analysis" }, undefined],
    ["user.message", "agent continuation", { isAutopilotContinuation: true }, undefined],
  ]) {
    let reads = 0;
    const data = { ...metadata, get content() { reads++; return content; } };
    const original = { ...entry(1, type), messageText: "stale partial text" };
    original.event.data = data;
    const projected = projectTimeline([original]);
    const hidden = metadata.phase === "analysis" || metadata.isAutopilotContinuation === true;
    assert.equal(reads, hidden ? 0 : 1, "Public text is normalized once, and hidden bodies are not read");
    assert.equal(projected.length, expected === undefined ? 0 : 1);
    if (expected !== undefined) {
      assert.equal(projected[0].messageText, expected);
      assert.equal(projected[0].event, original.event);
      assert.equal(original.messageText, "stale partial text");
      const hydrated = { ...projected[0], event: { ...original.event, data: { content: "Hydrated body" } } };
      assert.equal(projectTimeline([hydrated])[0].messageText, "Hydrated body");
    }
  }
});

test("tool error previews imply failure even when old events omit success", () => {
  const rows = projectTimeline([{ sequence: 1, event: {
    id: "error-only", sessionId: "s", generation: "g", type: "tool.execution_complete",
    timestamp: new Date().toISOString(), data: { toolCallId: "error-call", toolName: "view", errorPreview: "Not found" },
  } }]);
  assert.equal(rows[0].tool.status, "Failed");
});

test("modal metadata resolves a completed tool without guessing from a partial reading window", () => {
  const view = mergeToolView({ status: "Running", startedAt: "2026-01-01T00:00:00.000Z" }, {
    endedAt: "2026-01-01T00:00:02.000Z", success: true, output: "Recorded output",
  });
  assert.equal(view.status, "Completed");
  assert.equal(view.durationMs, 2000);
  assert.equal(view.output, "Recorded output");
});

test("speaker transitions identify subagents without repeating the same speaker through tool calls", () => {
  const make = (sequence, type, data) => ({
    sequence, event: { id: `speaker-${sequence}`, sessionId: "s", generation: "g", type, timestamp: new Date().toISOString(), data },
  });
  const messages = projectTimeline([
    make(1, "user.message", { content: "Start" }),
    make(2, "assistant.message", { content: "Starting the task" }),
    make(3, "assistant.message", { content: "Agent update", agentId: "worker" }),
    make(4, "tool.execution_start", { toolCallId: "child-call", toolName: "view", agentId: "worker" }),
    make(5, "assistant.message", { content: "Another agent update", agentId: "worker" }),
    make(6, "assistant.message", { content: "Root response" }),
  ]).filter((item) => item.event.type === "assistant.message");
  assert.deepEqual(messages.map((item) => item.showAssistantHeader), [true, true, false, true]);
});

test("operator filtering combines query, source, machine and observed status without mutating input", () => {
  const sessions = [
    session("offline", { connected: false, activity: "running" }),
    session("working", { activity: "running", pid: 421 }),
    session("attention", { activity: "waiting_permission", adapter: "herdr" }),
    session("other", { machineId: "machine-b" }),
  ];
  assert.deepEqual(filterSessions(sessions).map((item) => item.id), ["attention", "offline", "other", "working"]);
  assert.deepEqual(filterSessions(sessions, { query: "payments 421", source: "extension", machine: "machine-a", status: "working" }).map((item) => item.id), ["working"]);
  assert.deepEqual(filterSessions(sessions, { status: "offline" }).map((item) => item.id), ["offline"]);
  assert.equal(sessions[0].id, "offline");
  assert.deepEqual(summarize(sessions), { total: 4, connected: 3, working: 1, attention: 1, offline: 1, machines: 2, readonly: 0 });
});

test("summary counts only connected work, attention, read-only access and machines", () => {
  const rows = [
    session("offline", { connected: false, activity: "waiting_permission", pendingInteractions: 2,
      machineId: "offline-machine", capabilities: { prompt: false } }),
    session("waiting", { activity: "waiting", capabilities: { prompt: false } }),
    session("permission", { activity: "waiting_permission", pendingInteractions: 1, capabilities: { prompt: false } }),
    session("input", { activity: "waiting_input", machineId: "machine-b" }),
    session("running", { activity: "running", machineId: "machine-b" }),
  ];
  assert.deepEqual(summarize(rows), { total: 5, connected: 4, working: 2, attention: 2, offline: 1, machines: 2, readonly: 2 });
  assert.deepEqual(summarize([]), { total: 0, connected: 0, working: 0, attention: 0, offline: 0, machines: 0, readonly: 0 });
});

test("session IDs alone order each project despite changing names, activity, connectivity and timestamps", () => {
  const entries = [
    session("c", { title: "A", activity: "waiting_permission" }),
    session("a", { title: "Z", connected: false }),
    session("b", { title: "B", activity: "running" }),
  ];
  const ids = sessions => [...groupSessionProjects(new SessionInventory(sessions).view().sessions).values()]
    .map(group => group.sessions.map(s => s.id));
  assert.deepEqual(ids(entries), [["a", "b", "c"]]);
  assert.deepEqual(ids(entries.map((entry, index) => ({
    ...entry, title: String(9 - index), connected: true, activity: index === 1 ? "waiting_input" : "idle",
    updatedAt: new Date(1000 * (index + 1)).toISOString(),
  })).reverse()), [["a", "b", "c"]]);
  assert.deepEqual(entries.map(s => s.id), ["c", "a", "b"]);
});

test("session inventory projections retain canonical filtering, ordering and source precedence", () => {
  const sessions = [
    session("sdk", { activity: "running", pid: 421 }),
    session("sdk-child", { pid: 421 }),
    session("terminal", { adapter: "herdr", pid: 421, activity: "waiting_permission" }),
    session("archived-terminal", { adapter: "herdr", pid: 421, connected: false }),
    session("other-machine", { machineId: "machine-b", activity: "waiting_input" }),
    session("unknown-process", { adapter: "process", pid: undefined }),
  ];
  const inventory = new SessionInventory(sessions);
  assert.deepEqual(inventory.machines, ["machine-a", "machine-b"]);
  for (const showSecondary of [false, true]) {
    const candidates = showSecondary ? sessions : primarySessions(sessions);
    assert.deepEqual(inventory.view(showSecondary).counts, summarize(candidates));
    for (const query of ["", "  PAYMENTS 421 ", "sdk", "machine-b", "no match"]) {
      for (const status of ["all", "working", "attention", "offline"]) {
        for (const source of ["all", "extension", "herdr", "process"]) {
          for (const machine of ["all", "machine-a", "machine-b"]) {
            const options = { query, status, source, machine };
            assert.deepEqual(inventory.filter(options, showSecondary), filterSessions(candidates, options));
          }
        }
      }
    }
  }
  assert.deepEqual(sessions.map((item) => item.id), ["sdk", "sdk-child", "terminal", "archived-terminal", "other-machine", "unknown-process"]);
});

test("session inventory reuses projections and search text until its snapshot is replaced", () => {
  let titleReads = 0;
  const original = session("sdk");
  Object.defineProperty(original, "title", { enumerable: true, get() { titleReads++; return "Original title"; } });
  const inventory = new SessionInventory([original]);
  const view = inventory.view();
  assert.deepEqual(inventory.filter({ query: "", status: "all" }), [original]);
  assert.deepEqual(inventory.filter({ query: "original", machine: "other" }), []);
  assert.equal(titleReads, 0);
  for (let iteration = 0; iteration < 10; iteration++) {
    assert.equal(inventory.view(), view);
    assert.deepEqual(inventory.filter({ query: "original payments" }), [original]);
    assert.deepEqual(inventory.filter({ query: "" }), [original]);
    assert.deepEqual(inventory.filter({ query: "missing" }), []);
  }
  assert.equal(titleReads, 1);

  const updated = session("sdk", { title: "Renamed title", machineId: "machine-b", activity: "waiting_permission", pid: 999 });
  const replacement = new SessionInventory([updated]);
  assert.deepEqual(replacement.filter({ query: "original" }), []);
  assert.deepEqual(replacement.filter({ query: "renamed 999", status: "attention", machine: "machine-b" }), [updated]);
  assert.deepEqual(replacement.machines, ["machine-b"]);
  assert.equal(replacement.view().counts.attention, 1);
  const cleared = new SessionInventory();
  assert.deepEqual(cleared.filter(), []);
  assert.deepEqual(cleared.machines, []);
  assert.equal(cleared.view().counts.total, 0);
});

test("native inventories reuse the full projection without repeating legacy PID ranking", () => {
  const live = session("live"), child = session("child");
  let pidReads = 0;
  for (const item of [live, child]) Object.defineProperty(item, "pid", {
    enumerable: true, get() { pidReads++; return 100; },
  });
  const archived = session("archived", { connected: false, nativeDirectory: "present" });
  const hidden = session("hidden", { connected: false, nativeDirectory: "missing" });
  const inventory = new SessionInventory([live, archived, child, hidden], [{ id: "empty", connected: true }]);
  assert.equal(pidReads, 0, "Native inventories do not need PID ranking or search text on refresh");
  assert.equal(inventory.view(), inventory.view(true));
  assert.deepEqual(inventory.view().sessions, [archived, child, live]);
  assert.equal(inventory.view().counts.total, 3);
  assert.equal(inventory.view().counts.offline, 1);
  assert.equal(inventory.machineById.get("empty").sessions, 0);
  assert.deepEqual(inventory.filter({ query: "100" }), [archived, child, live]);
  assert.equal(pidReads, 2);
});

test("mixed-source inventories share complete views but retain independent projections when a source is suppressed", () => {
  const native = session("native"), terminal = session("terminal", { adapter: "herdr", pid: 200 });
  const complete = new SessionInventory([terminal, native]);
  assert.equal(complete.view(), complete.view(true));
  assert.deepEqual(complete.view().sessions, [native, terminal]);
  const suppressed = new SessionInventory([{ ...terminal, pid: native.pid }, native]);
  assert.notEqual(suppressed.view(), suppressed.view(true));
  assert.deepEqual(suppressed.view().sessions, [native]);
  assert.equal(suppressed.view().counts.total, 1);
  assert.equal(suppressed.view(true).counts.total, 2);
  assert.equal(complete.view().counts.total, 2);
});

test("the live event window remains bounded and deduplicated across forward and backward paging", () => {
  const EVENT_LIMIT = 500;
  const window = new OrderedWindow(EVENT_LIMIT);
  window.merge(Array.from({ length: 1200 }, (_, i) => entry(i + 1)));
  assert.equal(window.entries.length, EVENT_LIMIT);
  assert.equal(window.oldest, 701);
  window.merge([entry(1200), entry(1201)]);
  assert.equal(window.entries.length, EVENT_LIMIT);
  assert.equal(window.oldest, 702);
  window.merge(Array.from({ length: 100 }, (_, i) => entry(602 + i)), "older");
  assert.equal(window.entries.length, EVENT_LIMIT);
  assert.equal(window.oldest, 602);
  assert.equal(window.entries.at(-1).sequence, 1101);
  window.clear();
  assert.equal(window.oldest, null);
});

test("text cleanup preserves safe text without terminal commands or credentials", () => {
  assert.equal(cleanText("\x1b[31mhello\x1b[0m secret", "secret"), "hello [redacted]");
  assert.equal(cleanText("<script>literal text</script>"), "<script>literal text</script>");
});

test("one timeline merges a tool lifecycle while retaining its details and distinct calls", () => {
  const make = (sequence, type, data, generation = "g") => ({
    sequence, event: {
      id: `event-${sequence}`, sessionId: "s", generation, type,
      timestamp: new Date(1000 * sequence).toISOString(), data,
    },
  });
  const start = make(1, "tool.execution_start", { toolCallId: "call-1", toolName: "bash", arguments: '{"command":"npm test"}' });
  const running = projectTimeline([start]);
  const complete = make(3, "tool.execution_complete", { toolCallId: "call-1", success: true, output: "Passed" });
  const rows = projectTimeline([start, make(2, "assistant.message", { content: "Checking tests" }), complete]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].key, running[0].key);
  assert.notEqual(rows[0].revision, running[0].revision);
  assert.equal(rows[0].tool.status, "Completed");
  assert.equal(rows[0].tool.toolName, "bash");
  assert.equal(rows[0].tool.durationMs, 2000);
  assert.equal(rows[0].tool.output, "Passed");
  assert.match(rows[0].tool.arguments, /npm test/);
  assert.equal(projectTimeline([start, make(2, "tool.execution_complete", { toolCallId: "call-2", success: false })]).length, 2);
  assert.equal(projectTimeline([start, make(2, "tool.execution_complete", { toolCallId: "call-1", success: false }, "other-generation")]).length, 2);
  assert.equal(projectTimeline([complete])[0].tool.status, "Completed");
  assert.equal(projectTimeline([start, make(2, "tool.execution_complete", { toolCallId: "call-1", success: true }, "new-connection")], { mergeConnectionGenerations: true }).length, 1);
});

test("public message normalization rejects empty/internal envelopes and preserves visible content", () => {
  assert.equal(messageText({ content: "", reasoningText: "private", encryptedContent: "private", toolRequests: [{ name: "bash" }] }), "");
  assert.equal(messageText({ content: [
    { type: "text", text: "Hello " }, { type: "reasoning", text: "private" },
    { type: "output_text", text: "world" },
  ] }), "Hello world");
  assert.equal(messageText({ content: "", attachments: [{ path: "/private/file", type: "file" }] }), "1 attachment");
  assert.equal(isUserMessage({ type: "user.message", data: { source: "agent-worker" } }), false);
  assert.equal(isUserMessage({ type: "user.message", data: { isAutopilotContinuation: true } }), false);
  assert.equal(isUserMessage({ type: "user.message", data: { agentId: "worker-1" } }), false);
});

test("one user turn gets one assistant heading even with tool envelopes and multiple text chunks", () => {
  const make = (sequence, type, data) => ({ sequence, event: { id: `e${sequence}`, sessionId: "s", generation: "g", type, timestamp: new Date().toISOString(), data } });
  const projected = projectTimeline([
    make(1, "user.message", { content: "Start" }),
    make(2, "assistant.message", { content: "", toolRequests: [{ toolCallId: "t" }] }),
    make(3, "assistant.message", { content: "First text." }),
    make(4, "tool.execution_start", { toolCallId: "t", toolName: "bash" }),
    make(5, "assistant.message", { content: "Second text." }),
    make(6, "user.message", { content: "Continue" }),
    make(7, "assistant.message", { content: "Next turn." }),
  ]);
  const assistant = projected.filter((entry) => entry.event.type === "assistant.message");
  assert.deepEqual(assistant.map((entry) => entry.showAssistantHeader), [true, false, true]);
  assert.equal(projected.some((entry) => entry.sequence === 2), false);
});

test("public progress and response phases never substitute private reasoning text", () => {
  const make = (sequence, type, data) => ({ sequence, event: { id: `p${sequence}`, sessionId: "s", generation: "g", type, timestamp: new Date().toISOString(), data } });
  const items = projectTimeline([
    make(1, "user.message", { content: "Do the work" }),
    make(2, "assistant.message", { content: "Checking the implementation.", phase: "commentary" }),
    make(3, "assistant.message", { content: "private", phase: "analysis" }),
    make(4, "tool.execution_start", { toolName: "view", toolCallId: "t" }),
    make(5, "assistant.message", { content: "The implementation is ready.", phase: "final", reasoningText: "not public" }),
    make(6, "session.idle", {}),
  ]);
  const messages = items.filter((item) => item.event.type === "assistant.message");
  assert.deepEqual(messages.map((item) => item.messagePhase), ["progress", "response"]);
  assert.equal(messages.some((item) => item.messageText.includes("private")), false);
  assert.doesNotMatch(messages[1].messageText, /not public/);
});

test("primary observations prefer the SDK without conflating machines or archived generations", () => {
  const source = session("copilot-sdk");
  const inventory = [
    session("raw-process", { adapter: "process" }),
    session("herdr-pane", { adapter: "herdr" }),
    source,
    session("other-machine", { machineId: "machine-b", adapter: "process" }),
    session("archived-generation", { connected: false }),
    session("unmapped", { pid: undefined }),
  ];
  const primary = primarySessions(inventory);
  assert.equal(primary.length, 4);
  assert.ok(primary.includes(source));
  assert.ok(primary.some((item) => item.id === "other-machine"));
  assert.ok(primary.some((item) => item.id === "archived-generation"));
  assert.ok(primary.some((item) => item.id === "unmapped"));
  assert.equal(inventory.length, 6);
  const multiple = primarySessions([...inventory, session("second-sdk-session")]);
  assert.equal(multiple.length, 5);
  assert.ok(multiple.some((item) => item.id === "second-sdk-session"));
});
