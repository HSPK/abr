import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeStore } from "../../dist/storage/store.js";
import { IssueLaunches } from "../../dist/http/issue-launches.js";
import { compactStorage, migrateStorage } from "../../dist/storage/storage-maintenance.js";
import { storageHome } from "../../dist/shared/config.js";
import { commandResult, existingCommand } from "../../dist/sessions/commands.js";
import type { Command, Session } from "../../dist/protocol.js";
import type { ConnectionDelivery } from "../../dist/protocol/connection-delivery.js";
import { emptyProjectPlan, milestoneProgress, projectPlanSchema, type ProjectIssue } from "../../dist/protocol/projects.js";
import { projectKey } from "../../dist/protocol/favorites.js";
import { blankProject, mergeProject, projectPatch } from "../../dist/protocol/project-changes.js";

const makeSession = (): Session => {
  const machineId = randomUUID();
  return {
    id: `${machineId}:extension:native-session`, machineId, nativeSessionId: "native-session",
    generation: "generation-1", adapter: "extension", title: "Native session", cwd: "/workspace",
    connected: false, activity: "idle", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  };
};

test("existing folder colors gain a project icon without losing independent changes", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-project-icons-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "server.sqlite");
  const target = { machineId: randomUUID(), cwd: "/workspace" };
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE project_colors(machine_id TEXT, cwd TEXT, color TEXT, revision INTEGER, PRIMARY KEY(machine_id,cwd))");
  legacy.prepare("INSERT INTO project_colors VALUES (?,?,'blue',3)").run(target.machineId, target.cwd);
  legacy.close();
  const store = new BridgeStore(path, { history: false });
  try {
    assert.deepEqual(store.projectColors(), [{ ...target, color: "blue", icon: "cube", revision: 3 }]);
    assert.deepEqual(store.setProjectColor({ ...target, icon: "code" }), { ...target, color: "blue", icon: "code", revision: 4 });
    store.setProjectColor({ ...target, color: "green" });
    assert.deepEqual(store.projectColors(), [{ ...target, color: "green", icon: "code", revision: 5 }]);
    assert.throws(() => store.setProjectColor(target));
  } finally { store.close(); }
});

test("upgrading removes Focus data without losing sessions or mixing project workspaces", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-projects-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "server.sqlite");
  const session = makeSession();
  const target = { machineId: session.machineId, cwd: session.cwd };
  const store = new BridgeStore(path, { history: false });
  store.putSession(session);
  const original = store.getProject(target);
  const saved = store.setProject({ ...original, progress: 42 });
  assert.ok(saved);
  assert.equal(store.setProject(original), undefined);
  store.close();
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE focus_state(body TEXT); CREATE TABLE focus_receipts(body TEXT);");
  legacy.close();
  const reopened = new BridgeStore(path, { history: false });
  try {
    assert.deepEqual(reopened.getSession(session.id), session);
    assert.deepEqual(reopened.getProject({ ...target, cwd: `${target.cwd}/` }), saved);
    assert.equal(reopened.getProject({ ...target, machineId: randomUUID() }).revision, 0);
    assert.equal(reopened.getProject({ ...target, cwd: "/other/workspace" }).revision, 0);
  } finally { reopened.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('focus_state','focus_receipts')").all(), []);
  } finally { db.close(); }
});

function task(id: number, changes: Partial<ProjectIssue> = {}): ProjectIssue {
  return { id, title: `Task ${id}`, description: "", labels: [], status: "Todo", priority: "None",
    relations: [], sessionIds: [], activity: [], ...changes };
}

test("legacy projects migrate atomically, keep a rollback snapshot and sync only changed records", async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-records-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "server.sqlite");
  const target = { machineId: randomUUID(), cwd: "/example" };
  const key = projectKey(target.machineId, target.cwd);
  const image = { mimeType: "image/png" as const, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" };
  const document = { id: randomUUID(), title: "Design", markdown: "Original" };
  const entries = Array.from({ length: 100 }, (_, i) => ({ kind: "change" as const, text: `Changed ${i}`, at: new Date().toISOString() }));
  const original = { ...blankProject(target), revision: 12, documents: [document],
    plan: { ...emptyProjectPlan(), nextIssue: 3, issues: [task(1, { images: [image], activity: entries }), task(2)] } };
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE projects(key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL)");
  legacy.prepare("INSERT INTO projects VALUES (?,?,?)").run(key, JSON.stringify(original), original.revision);
  legacy.close();
  const store = new BridgeStore(path, { history: false });
  try {
    assert.deepEqual(store.getProject(target), original);
    const view = mergeProject(blankProject(target), store.syncProject(target, {}));
    assert.equal(view.documents[0]!.markdown, "");
    assert.equal(view.plan!.issues[0]!.images, undefined);
    const next = structuredClone(view);
    const entry = { kind: "comment" as const, at: new Date().toISOString(), text: "Reviewed" };
    next.plan!.issues[0]!.activity.push(entry);
    const patch = projectPatch(view, next);
    assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(patch.patch))), ["append"]);
    assert.deepEqual(store.patchProject(patch), { ...target, revision: 13 });
    assert.equal(store.patchProject(patch), undefined);
    const sync = store.syncProject(target, { since: 12 });
    assert.deepEqual(Object.keys(sync.changes), ["issues"]);
    assert.deepEqual(sync.changes.issues?.map(row => row.id), [1]);
    const detail = store.syncProject(target, { since: 12, issue: 1 });
    assert.deepEqual(detail.changes.issues?.[0]?.activity, [entry]);
    assert.equal(detail.changes.issues?.[0]?.images, undefined);
    assert.deepEqual(store.syncProject(target, { since: 13 }).changes, {});
    const full = store.getProject(target);
    assert.deepEqual(mergeProject(original, detail), full);
    assert.deepEqual(full.documents, [document]);
    assert.deepEqual(full.plan!.issues[0]!.activity, [...entries, entry]);
    assert.deepEqual(full.plan!.issues[0]!.images, [image]);
  } finally { store.close(); }
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT body FROM projects WHERE key=?").get(key)!.body, JSON.stringify(original));
    assert.deepEqual(check.prepare("SELECT kind FROM project_records WHERE revision=13 ORDER BY kind").all().map(row => row.kind),
      ["activity", "header", "issues"]);
  } finally { check.close(); }
});

test("issue launches bind out-of-order registrations without a browser and ignore mismatched targets", async t => {
  const store = new BridgeStore(":memory:", { history: false });
  const launches = new IssueLaunches(store);
  t.after(() => { launches.close(); store.close(); });
  const base = makeSession();
  const { machineId, cwd } = base;
  const target = { machineId, cwd };
  const plan = { ...emptyProjectPlan(), nextIssue: 3, issues: [task(1), task(2)] };
  store.setProject({ ...store.getProject(target), plan });
  const launch = (issue: number, id = randomUUID(), nativeSessionId = id) => {
    const request = { operation: "session-open", launcher: "herdr", cwd, id } as const;
    return launches.open(machineId, String(issue), request, async () => ({ ...request, nativeSessionId, attach: "herdr" }));
  };
  const register = (nativeSessionId: string, directory = cwd) => {
    const id = `${machineId}:extension:${nativeSessionId}`;
    store.putSession({ ...base, id, nativeSessionId, cwd: directory, connected: true });
    return id;
  };
  const links = () => store.getProject(target).plan!.issues.map(item => item.sessionIds);
  const first = randomUUID(), second = randomUUID();
  await Promise.all([launch(1, first), launch(2, second)]);
  await assert.rejects(launch(2, first), /already exists/);
  const unrelated = randomUUID();
  await assert.rejects(launch(1, unrelated, randomUUID()), /receipt did not match/);
  register(unrelated);
  const wrong = randomUUID();
  await launch(1, wrong);
  register(wrong, "/other");
  assert.deepEqual(links(), [[], []]);
  const b = register(second);
  assert.deepEqual(links(), [[], [b]]);
  const a = register(first);
  assert.deepEqual(links(), [[a], [b]]);
  const stopped = randomUUID();
  await launch(1, stopped);
  launches.close();
  register(stopped);
  assert.deepEqual(links(), [[a], [b]]);
});

test("launch links require a connected generation in the project and add one activity even on replay", t => {
  const store = new BridgeStore(":memory:", { history: false });
  t.after(() => store.close());
  const session = { ...makeSession(), connected: true };
  const target = { machineId: session.machineId, cwd: session.cwd };
  const link = { ...target, issueId: 1, sessionId: session.id, generation: session.generation };
  const plan = { ...emptyProjectPlan(), nextIssue: 2, issues: [task(1)] };
  const original = store.setProject({ ...store.getProject(target), plan })!;
  store.putSession(session);
  assert.equal(store.linkIssueSession({ ...link, generation: "replaced" }), undefined);
  assert.equal(store.linkIssueSession({ ...link, issueId: 2 }), undefined);
  store.putSession({ ...session, cwd: "/elsewhere" });
  assert.equal(store.linkIssueSession(link), undefined);
  store.putSession({ ...session, connected: false });
  assert.equal(store.linkIssueSession(link), undefined);
  assert.deepEqual(store.getProject(target), original);
  store.putSession(session);
  assert.deepEqual(store.linkIssueSession(link), { revision: 2, changed: true });
  assert.deepEqual(store.linkIssueSession(link), { revision: 2, changed: false });
  const issue = store.getProject(target).plan!.issues[0]!;
  assert.deepEqual(issue.sessionIds, [session.id]);
  assert.equal(issue.leadSessionId, session.id);
  assert.deepEqual(issue.activity.map(entry => entry.text), ["Started lead session"]);
  const second = { ...session, nativeSessionId: "second", id: `${session.machineId}:extension:second` };
  store.putSession(second);
  assert.deepEqual(store.linkIssueSession({ ...link, sessionId: second.id }), { revision: 3, changed: true });
  const linked = store.getProject(target);
  const both = linked.plan!.issues[0]!;
  assert.deepEqual(both.sessionIds, [session.id, second.id]);
  assert.equal(both.leadSessionId, session.id);
  delete both.leadSessionId;
  const saved = store.setProject(linked)!;
  assert.equal(saved.plan!.issues[0]!.leadSessionId, session.id);
  store.putSession({ ...second, cwd: "/elsewhere" });
  assert.equal(store.setProject({ ...saved, plan: { ...plan, issues: [{ ...both, leadSessionId: second.id }] } }), undefined);
  both.sessionIds = [second.id];
  assert.equal(store.setProject({ ...linked, revision: saved.revision }), undefined);
  assert.equal(projectPlanSchema.safeParse({ ...plan, issues: [{ ...both, leadSessionId: session.id }] }).success, false);
});

test("planning counts only active leaf issues and rejects broken hierarchies and dependencies", () => {
  const id = randomUUID();
  const plan = projectPlanSchema.parse({ ...emptyProjectPlan(), nextIssue: 6, milestones: [{ id, title: "Launch" }],
    issues: [task(1, { milestoneId: id }), task(2, { parentId: 1, status: "Done" }), task(3, { parentId: 1 }),
      task(4, { status: "Canceled", milestoneId: id }), task(5)] });
  assert.deepEqual(milestoneProgress(plan, id), { done: 1, total: 2, percent: 50 });
  assert.deepEqual(milestoneProgress(plan), { done: 1, total: 3, percent: 33 });
  const blockedBy = (id: number, issueId: number) => task(id, { relations: [{ type: "Blocked by", issueId }] });
  for (const issues of [
    [task(1, { parentId: 3 }), task(2, { parentId: 1 }), task(3, { parentId: 2 })],
    [task(1, { parentId: 2 })],
    [task(1, { parentId: 1 })], [task(1), task(1)], [task(6)], [task(1, { milestoneId: randomUUID() })],
    [task(1, { dueDate: "2026-02-29" })], [blockedBy(1, 2)], [blockedBy(1, 2), blockedBy(2, 3), blockedBy(3, 1)],
  ]) assert.equal(projectPlanSchema.safeParse({ ...plan, issues }).success, false);
  for (const url of ["javascript:void(0)", "https://user@example.org/", "invalid"]) {
    assert.equal(projectPlanSchema.safeParse({ ...plan, resources: [{ title: "Site", url }] }).success, false);
  }
});

test("project plans preserve legacy data, bind new links to the workspace and never recycle issue numbers", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-plan-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "server.sqlite");
  const session = makeSession(), other = makeSession();
  const target = { machineId: session.machineId, cwd: session.cwd };
  const store = new BridgeStore(path, { history: false });
  store.putSession(session);
  store.putSession(other);
  const old = store.setProject({ ...store.getProject(target), summary: "Keep", progress: 42 })!;
  const plan = { ...emptyProjectPlan(), nextIssue: 2, issues: [task(1, { sessionIds: [session.id] })] };
  assert.equal(store.setProject({ ...old, plan: { ...plan, issues: [task(1, { sessionIds: [other.id] })] } }), undefined);
  const saved = store.setProject({ ...old, plan });
  assert.ok(saved);
  assert.equal(store.setProject({ ...old, plan }), undefined);
  store.close();
  const reopened = new BridgeStore(path, { history: false });
  try {
    assert.deepEqual(reopened.getProject(target), { ...old, plan: { ...plan,
      issues: [task(1, { sessionIds: [session.id], leadSessionId: session.id })] }, revision: 2 });
    const removed = reopened.setProject({ ...saved, plan: { ...plan, issues: [] } })!;
    assert.equal(reopened.setProject({ ...removed, plan }), undefined);
    assert.equal(reopened.setProject({ ...old, revision: removed.revision }), undefined);
  } finally { reopened.close(); }
});

test("storage migration preserves every table and receipt, keeps originals and redirects compaction", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-migration-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, "databases"), target = makeSession();
  const command: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "prompt", text: "Pending fixture" };
  for (const name of ["server.sqlite", "daemon.sqlite"]) {
    const store = new BridgeStore(join(home, name), { history: false });
    store.putSession(target);
    store.addCommand(command, commandResult(command, "queued"));
    store.saveBrowserSession("session-hash", "fingerprint", "2099-01-01T00:00:00.000Z");
    store.close();
  }
  await writeFile(join(home, "config.json"), '{"unchanged":true}\n', { mode: 0o600 });
  const result = await migrateStorage(home, directory);
  assert.deepEqual(result.databases, ["server.sqlite", "daemon.sqlite"]);
  assert.equal(await storageHome(home), directory);
  assert.equal(await readFile(join(home, "config.json"), "utf8"), '{"unchanged":true}\n');
  for (const name of result.databases) {
    const source = new BridgeStore(join(home, name), { history: false, readOnly: true });
    const copied = new BridgeStore(join(directory, name), { history: false, readOnly: true });
    try {
      assert.deepEqual(copied.command(command.id), source.command(command.id));
      assert.deepEqual(copied.getSession(target.id), target);
      assert.equal((await stat(join(directory, name))).mode & 0o777, 0o600);
    } finally { source.close(); copied.close(); }
  }
  assert.deepEqual((await migrateStorage(home, directory)).databases, []);
  const compacted = await compactStorage(home, { dropHistory: true });
  assert.equal(compacted.length, 2);
  assert.equal((await stat(join(directory, "server.sqlite"))).size > 0, true);
});

test("storage migration refuses active databases and occupied destinations without switching settings", async t => {
  const home = await mkdtemp(join(tmpdir(), "abr-migration-busy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, "databases"), source = new BridgeStore(join(home, "server.sqlite"), { history: false });
  try { await assert.rejects(migrateStorage(home, directory), /open or busy/); }
  finally { source.close(); }
  assert.equal(await storageHome(home), home);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "server.sqlite"), "Do not overwrite", { mode: 0o600 });
  await assert.rejects(migrateStorage(home, directory), /already contains/);
  assert.equal(await readFile(join(directory, "server.sqlite"), "utf8"), "Do not overwrite");
  assert.equal(await storageHome(home), home);
});

test("offline compaction drops duplicate bodies while preserving metadata, logins and command identity", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-compact-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const untouched = join(home, "native-copilot-fixture.jsonl");
  await writeFile(untouched, "Native Copilot history must remain untouched.\n", { mode: 0o600 });
  const config = join(home, "config.json");
  await writeFile(config, '{"fixture":"configuration must remain untouched"}\n', { mode: 0o600 });
  const target = makeSession();
  const pending: Command = { id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "prompt", text: "pending instruction" };
  const settled: Command = { ...pending, id: randomUUID(), text: "settled instruction must not be retained" };
  const connectionDelivery: ConnectionDelivery = { id: randomUUID(), connector: "teams", connectionRevision: randomUUID(),
    target: target.id, createdAt: new Date().toISOString(), status: "sent" };
  const project = { machineId: target.machineId, cwd: target.cwd, status: "In progress" as const, progress: 42,
    documents: [{ id: randomUUID(), title: "Plan", markdown: "# Next steps" }], revision: 0 };
  for (const name of ["server.sqlite", "daemon.sqlite"]) {
    const path = join(home, name);
    const legacy = new BridgeStore(path);
    legacy.setProject(project);
    legacy.putSession(target);
    legacy.setAnnotations(target.id, { name: "Project label", tags: ["work"], revision: 0 });
    legacy.setReadMarker({ sessionId: target.id, generation: target.generation, responseId: null, manualUnread: true, revision: 0 });
    legacy.setMessagePin({ sessionId: target.id, eventId: "bookmark", sequence: 12, pinned: true });
    legacy.addInbox({ id: randomUUID(), sessionId: target.id, generation: target.generation, createdAt: new Date().toISOString(),
      sessionTitle: target.title, title: "Build", body: "Review the failed step." });
    legacy.changeInbox({ sequence: 1, action: "archive" });
    legacy.setFavorite({ kind: "project", machineId: target.machineId, cwd: target.cwd }, true);
    legacy.setAlias({ target: { kind: "machine", machineId: target.machineId }, name: "Build box", revision: 0 });
    legacy.setProjectColor({ machineId: target.machineId, cwd: target.cwd, color: "green" });
    legacy.registerMachine(target.machineId, "fixture-host");
    legacy.disconnectMachine(target.machineId);
    legacy.addCommand(pending, commandResult(pending, "queued"));
    legacy.addCommand(settled, commandResult(settled, "accepted"));
    legacy.claimConnectionDelivery("a".repeat(64), connectionDelivery);
    assert.ok(legacy.claimPermission(target.id, target.generation, pending.id, 1));
    legacy.addEvents(Array.from({ length: 32 }, (_, index) => ({
      id: randomUUID(), sessionId: target.id, generation: target.generation,
      type: index % 2 ? "assistant.message" : "terminal.snapshot", timestamp: new Date().toISOString(),
      data: { content: `Discard duplicate ${index}. ${"Copied conversation body. ".repeat(1024)}` },
    })));
    legacy.close();
    const db = new DatabaseSync(path);
    db.exec("ALTER TABLE commands DROP COLUMN fingerprint");
    db.prepare("UPDATE commands SET body=? WHERE id=?").run(JSON.stringify(settled), settled.id);
    db.prepare("INSERT INTO browser_sessions VALUES (?,?,?)").run("fixture-session-hash", "fixture-credential-fingerprint", "2099-01-01T00:00:00.000Z");
    db.close();
  }
  const results = await compactStorage(home, { dropHistory: true });
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.ok(result.afterBytes < result.beforeBytes / 4);
    assert.deepEqual(result.retainedRows, { sessions: 1, machines: 1, commands: 2, browser_sessions: 1, session_annotations: 1, session_read_markers: 1, connection_deliveries: 1, favorites: 2, inventory_aliases: 1,
      project_colors: 1, projects: 0, project_records: 7, message_pins: 1, permission_claims: 1, inbox: 1, teams_pending: 0 });
    const path = join(home, result.database);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const current = new BridgeStore(path, { history: false });
    assert.equal(current.inbox({ folder: "archive" }).items[0]?.body, "Review the failed step.");
    assert.equal(current.setProject(project), undefined);
    assert.deepEqual(current.getProject({ machineId: target.machineId, cwd: target.cwd }), { ...project, revision: 1 });
    assert.deepEqual(current.getSession(target.id), target);
    assert.deepEqual(current.annotations()[target.id], { name: "Project label", tags: ["work"], revision: 1 });
    assert.deepEqual(current.readMarkers()[target.id], { revision: 1, responseId: null, manualUnread: true });
    assert.deepEqual(current.messagePins(), [{ sessionId: target.id, revision: 1, items: [{ eventId: "bookmark", sequence: 12 }] }]);
    assert.equal(current.machines()[0]?.hostname, "fixture-host");
    assert.deepEqual(current.favorites(), { revision: 1, items: [{ kind: "project", machineId: target.machineId, cwd: target.cwd }] });
    assert.deepEqual(current.aliases(), [{ target: { kind: "machine", machineId: target.machineId }, name: "Build box", revision: 1 }]);
    assert.deepEqual(current.projectColors(), [{ machineId: target.machineId, cwd: target.cwd, color: "green", icon: "cube", revision: 1 }]);
    assert.equal(existingCommand(current, settled)?.status, "accepted");
    assert.equal(existingCommand(current, pending)?.status, "queued");
    assert.deepEqual(current.connectionDelivery(connectionDelivery.id), { fingerprint: "a".repeat(64), receipt: connectionDelivery });
    assert.equal(current.claimPermission(target.id, target.generation, pending.id, 2), false);
    assert.equal(current.claimPermission(target.id, target.generation, randomUUID(), 1), false);
    assert.throws(() => existingCommand(current, { ...settled, text: "different content" }), /different content/);
    current.close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name));
      assert.equal(tables.some((name) => ["events", "event_projection", "tool_details"].includes(name) || name.startsWith("event_search")), false);
      assert.deepEqual(db.prepare("SELECT * FROM browser_sessions").all().map((row) => ({ ...row })), [{
        session_hash: "fixture-session-hash", credential_fingerprint: "fixture-credential-fingerprint", expires_at: "2099-01-01T00:00:00.000Z",
      }]);
      assert.doesNotMatch(String(db.prepare("SELECT body FROM commands WHERE id=?").get(settled.id)?.body), /settled instruction/);
      assert.match(String(db.prepare("SELECT body FROM commands WHERE id=?").get(pending.id)?.body), /pending instruction/);
    } finally { db.close(); }
  }
  assert.equal(await readFile(untouched, "utf8"), "Native Copilot history must remain untouched.\n");
  assert.equal(await readFile(config, "utf8"), '{"fixture":"configuration must remain untouched"}\n');
});

test("compaction requires explicit history deletion and locks both originals before replacing either", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-compact-open-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const server = new BridgeStore(join(home, "server.sqlite"));
  server.close();
  const serverInode = (await stat(join(home, "server.sqlite"))).ino;
  const daemon = new BridgeStore(join(home, "daemon.sqlite"));
  try {
    await assert.rejects(compactStorage(home, { dropHistory: false }), /explicit --drop-history/);
    await assert.rejects(compactStorage(home, { dropHistory: true }), /Database is open/);
    assert.equal((await stat(join(home, "server.sqlite"))).ino, serverInode);
    assert.equal((await readdir(home)).some((name) => name.includes(".compact-")), false);
    const original = new DatabaseSync(join(home, "server.sqlite"), { readOnly: true });
    try { assert.ok(original.prepare("SELECT name FROM sqlite_master WHERE name='events'").get()); }
    finally { original.close(); }
  } finally { daemon.close(); }
});

test("unknown tables and symlinked databases are retained rather than discarded", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-compact-refuse-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "server.sqlite");
  const store = new BridgeStore(path);
  store.close();
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE custom_metadata (value TEXT); INSERT INTO custom_metadata VALUES ('keep');");
  db.close();
  await assert.rejects(compactStorage(home, { dropHistory: true }), /Unknown database table custom_metadata/);
  const retained = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(retained.prepare("SELECT value FROM custom_metadata").get()?.value, "keep"); }
  finally { retained.close(); }
  await symlink(path, join(home, "daemon.sqlite"));
  await assert.rejects(compactStorage(home, { dropHistory: true }), /symlinked/);
});

test("exclusive source locks survive copy commits and normalization until both atomic replacements are installed", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-compact-locks-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const originals = new Map<string, number>();
  for (const name of ["server.sqlite", "daemon.sqlite"]) {
    const path = join(home, name);
    const store = new BridgeStore(path);
    store.putSession(makeSession());
    store.close();
    originals.set(path, (await stat(path)).ino);
  }
  const closeDatabase = DatabaseSync.prototype.close;
  const closeStore = BridgeStore.prototype.close;
  let probes = 0;
  let sourceCloses = 0;
  const databaseMock = context.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    const path = String(this.prepare("PRAGMA database_list").all().find((row) => row.name === "main")?.file);
    if (originals.has(path)) {
      for (const [originalPath, inode] of originals) {
        assert.notEqual(statSync(originalPath).ino, inode, "no original handle may close before both replacements are installed");
      }
      sourceCloses++;
    }
    closeDatabase.call(this);
  });
  const storeMock = context.mock.method(BridgeStore.prototype, "close", function (this: BridgeStore) {
    closeStore.call(this);
    for (const path of originals.keys()) {
      const lateReader = new DatabaseSync(path);
      try {
        assert.throws(() => lateReader.prepare("SELECT COUNT(*) FROM sessions").get(), /database is locked/,
          "a connection arriving during preparation cannot access an exclusively locked original");
      } finally { closeDatabase.call(lateReader); }
      probes++;
    }
  });
  const results = await compactStorage(home, { dropHistory: true });
  storeMock.mock.restore();
  databaseMock.mock.restore();
  assert.equal(results.length, 2);
  assert.equal(sourceCloses, 2);
  assert.ok(probes >= 8, "both originals stay locked through both replacement initialization and normalization");
});

test("failed normalization of the second replacement keeps both original databases and command records", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-compact-validate-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const target = makeSession();
  const command: Command = {
    id: randomUUID(), sessionId: target.id, generation: target.generation, kind: "prompt", text: "retain on failure",
  };
  const inodes = new Map<string, number>();
  for (const name of ["server.sqlite", "daemon.sqlite"]) {
    const path = join(home, name);
    const store = new BridgeStore(path);
    store.putSession(target);
    store.addCommand(command, commandResult(command, "queued"));
    store.close();
    inodes.set(path, (await stat(path)).ino);
  }
  const broken = new DatabaseSync(join(home, "daemon.sqlite"));
  broken.prepare("UPDATE commands SET result=? WHERE id=?").run(
    JSON.stringify({ ...commandResult(command, "accepted"), sessionId: "inconsistent-target" }), command.id,
  );
  broken.close();
  await assert.rejects(compactStorage(home, { dropHistory: true }), /Stored command receipt target mismatch/);
  for (const [path, inode] of inodes) {
    assert.equal((await stat(path)).ino, inode);
    const original = new DatabaseSync(path, { readOnly: true });
    try {
      assert.ok(original.prepare("SELECT name FROM sqlite_master WHERE name='events'").get());
      assert.equal(original.prepare("SELECT body FROM commands WHERE id=?").get(command.id)?.body, JSON.stringify(command));
    } finally { original.close(); }
  }
  assert.equal((await readdir(home)).some((name) => name.includes(".compact-")), false);
});

test("an idle WAL BridgeStore in another process prevents maintenance until it closes", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-compact-process-"));
  const path = join(home, "daemon.sqlite");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { BridgeStore } from ${JSON.stringify(new URL("../../dist/storage/store.js", import.meta.url).href)};
    const store = new BridgeStore(process.argv[1], { history: false });
    process.stdin.resume();
    process.stdin.on("end", () => { store.close(); process.exit(0); });
    process.stdout.write("ready\\n");
  `, path], { stdio: ["pipe", "pipe", "pipe"] });
  context.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    await rm(home, { recursive: true, force: true });
  });
  assert.match(String((await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) }))[0]), /ready/);
  await assert.rejects(compactStorage(home, { dropHistory: true }), /Database is open/);
  const exited = once(child, "exit");
  child.stdin.end();
  assert.equal((await exited)[0], 0);
  assert.equal((await compactStorage(home, { dropHistory: true })).length, 1);
});

test("symlinked SQLite sidecars are rejected without touching their targets", async (context) => {
  const home = await mkdtemp(join(process.cwd(), ".abr-compact-sidecar-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "server.sqlite");
  const store = new BridgeStore(path);
  store.close();
  const native = join(home, "native-fixture.jsonl");
  await writeFile(native, "Do not follow SQLite sidecars into native storage.\n", { mode: 0o600 });
  await symlink(native, `${path}-wal`);
  await assert.rejects(compactStorage(home, { dropHistory: true }), /symlinked or nonregular SQLite sidecar/);
  assert.equal(await readFile(native, "utf8"), "Do not follow SQLite sidecars into native storage.\n");
});
