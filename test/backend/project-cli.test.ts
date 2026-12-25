import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ErgaClient } from "../../dist/client.js";
import { emptyProjectPlan } from "../../dist/protocol/projects.js";
import { startServer } from "../../dist/server.js";
import { initialize } from "../../dist/shared/config.js";

const execute = promisify(execFile);
const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

async function fixture(t: TestContext, persistence = {}) {
  const home = await mkdtemp(join(tmpdir(), "abr-plan-"));
  const { machineId, server: { token } } = await initialize(home);
  const service = await startServer({ home, token, host: "127.0.0.1", port: 0, persistence });
  t.after(async () => { await service.close(); await rm(home, { recursive: true, force: true }); });
  const address = service.server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const target = { machineId, cwd: home };
  const other = randomUUID();
  for (const [id, nativeSessionId] of [[machineId, "demo"], [machineId, "helper"], [other, "demo"]] as const) {
    service.store.putSession({
      machineId: id, id: `${id}:extension:${nativeSessionId}`, nativeSessionId, adapter: "extension",
      generation: "test", title: "Example", cwd: home, connected: false, activity: "idle",
      capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, updatedAt: new Date().toISOString(),
    });
  }
  await service.store.flush();
  const invoke = async (nativeId: string, body: string, ...args: string[]) => {
    const job = execute(process.execPath, [cli, ...args, "--server", url, "--json"],
      { cwd: home, env: { ...process.env, ABR_HOME: home, ABR_SERVER_TOKEN: token, COPILOT_AGENT_SESSION_ID: nativeId } });
    job.child.stdin!.end(body);
    const { stdout } = await job;
    return JSON.parse(stdout);
  };
  const input = (body: string, ...args: string[]) => invoke("", body, ...args);
  const as = (nativeId: string, ...args: string[]) => invoke(nativeId, "", ...args);
  return { run: (...args: string[]) => input("", ...args), as, input, target, other, client: new ErgaClient(url, token) };
}

test("issue leads survive collaboration and transfer independently of parent and link order", async t => {
  const { run, as, target, other } = await fixture(t);
  const lead = `${target.machineId}:extension:demo`, helper = `${target.machineId}:extension:helper`;
  await run("issue", "create", "Parent", "--session", helper);
  await run("issue", "create", "Child", "--parent", "1", "--session", lead);
  const added = await as("demo", "issue", "update", "2", "--session", helper);
  assert.equal(added.issue.leadSessionId, lead);
  assert.deepEqual(added.issue.collaboratorSessionIds, [helper]);
  assert.equal((await as("helper", "issue", "info", "2")).sessionRole, "collaborator");
  await assert.rejects(as("helper", "issue", "update", "2", "--status", "In review"), /collaborator/);
  await assert.rejects(as("helper", "issue", "update", "2", "--lead-session", helper), /collaborator/);
  await assert.rejects(run("issue", "update", "2", "--unlink-session", lead), /before unlinking/);
  await assert.rejects(run("issue", "update", "2", "--lead-session", `${other}:extension:demo`), /not linked/);
  const comment = await as("helper", "issue", "comment", "2", "Ready for the lead");
  await assert.rejects(run("issue", "update", "2", "--lead-session", helper, "--revision", String(added.revision)), /Project changed/);
  const handoff = await as("demo", "issue", "update", "2", "--lead-session", helper, "--revision", String(comment.revision));
  assert.deepEqual(handoff.issue.sessionIds, [lead, helper]);
  assert.deepEqual(handoff.issue.collaboratorSessionIds, [lead]);
  assert.equal((await as("helper", "issue", "info", "2")).sessionRole, "lead");
  await assert.rejects(as("demo", "issue", "delete", "2", "--yes"), /collaborator/);
  await as("helper", "issue", "update", "2", "--unlink-session", lead, "--status", "In review");
  const unlinked = await run("issue", "update", "2", "--unlink-session", helper);
  assert.equal(unlinked.issue.leadSessionId, undefined);
  assert.deepEqual(unlinked.issue.sessionIds, []);
  assert.equal((await run("issue", "info", "1")).issue.leadSessionId, helper);
});

test("project CLI pins the machine and cwd, preserves documents and refuses stale edits", async t => {
  const { run, target, other, client } = await fixture(t);
  const document = { id: randomUUID(), title: "Plan", markdown: "Keep this" };
  const first = await client.saveProject({ ...await client.project(target), documents: [document] });
  assert.equal((await run("project", "list")).projects.length, 2);
  const overview = await run("project", "update", "--status", "In progress", "--priority", "High",
    "--target-date", "2027-03-02", "--description", "**v1**", "--revision", String(first.revision));
  assert.equal(overview.machineId, target.machineId);
  assert.equal(overview.cwd, target.cwd);
  assert.equal(overview.status, "In progress");
  assert.equal(overview.documents[0].markdown, undefined);
  await run("project", "note", "Release staged", "--health", "On track");
  await assert.rejects(run("project", "update", "--summary", "stale", "--revision", String(overview.revision)), /Project changed/);
  await assert.rejects(client.saveProject(first), /409/);
  const saved = await client.project(target);
  assert.deepEqual(saved.documents, [document]);
  assert.equal(saved.plan?.updates[0]?.text, "Release staged");
  assert.equal(saved.plan?.health, "On track");
  assert.equal(saved.plan?.targetDate, "2027-03-02");
  assert.equal(saved.revision, 3);
  assert.equal((await run("project", "info", "--machine", other, "--cwd", target.cwd + "/")).revision, 0);
  await assert.rejects(run("issue", "create", "Wrong target", "--cwd", join(target.cwd, "missing")), /404/);
});

test("document commands share Overview content, isolate targets and protect reviewed edits", async t => {
  const { run, input, target, other, client } = await fixture(t);
  const original = { id: randomUUID(), title: "Routing", markdown: "# Keep me" };
  await client.saveProject({ ...await client.project(target), documents: [original] });
  const created = await run("project", "document", "create", "Plan", "--markdown", "Start\n\n**Routing**", "--revision", "1");
  const id = created.document.id;
  const list = await run("project", "document", "list");
  assert.deepEqual(list.documents, [{ id: original.id, title: "Routing" }, { id, title: "Plan" }]);
  const search = await run("project", "document", "search", "ROUTING");
  assert.deepEqual(search.documents.map((row: { id: string }) => row.id), [original.id, id]);
  assert.match(search.documents[1].excerpt, /Routing/);
  await assert.rejects(run("project", "document", "info", id, "--machine", other, "--cwd", target.cwd), /404/);
  const read = await run("project", "document", "info", id);
  assert.deepEqual(read.document, created.document);
  await assert.rejects(run("project", "document", "update", id, "--title", "Blind"), /--revision/);
  await run("project", "note", "Web update");
  await assert.rejects(run("project", "document", "update", id, "--title", "Stale", "--revision", String(read.revision)), /Project changed/);
  const renamed = await run("project", "document", "update", id, "--title", "Design", "--revision", "3");
  assert.equal(renamed.document.markdown, read.document.markdown);
  const markdown = "# 路由\n\nUse `exact` paths.\n";
  await input(markdown, "project", "document", "update", id, "--stdin", "--revision", String(renamed.revision));
  const saved = await client.project(target);
  assert.deepEqual(saved.documents, [original, { id, title: "Design", markdown }]);
  assert.equal(saved.plan?.updates[0]?.text, "Web update");
});

test("issue context uses the inherited milestone and bounded Overview data without unrelated bodies", async t => {
  const { run, target, client } = await fixture(t);
  const plan = emptyProjectPlan();
  const first = { id: randomUUID(), title: "Design" }, active = { id: randomUUID(), title: "Beta" };
  plan.milestones.push(first, active);
  const base = { status: "Todo" as const, priority: "None" as const, labels: [], sessionIds: [], relations: [], activity: [] };
  plan.issues.push({ ...base, id: 1, title: "Parent", description: "Other issue", milestoneId: first.id },
    { ...base, id: 2, title: "Child", description: "Review", parentId: 1 },
    { ...base, id: 3, title: "Ship", status: "In progress", description: "Work", milestoneId: active.id });
  plan.nextIssue = 4;
  for (const day of [2, 4, 1, 3]) plan.updates.push({ id: randomUUID(), at: `2026-01-0${day}T00:00:00Z`, text: String(day).repeat(1000) });
  const doc = { id: randomUUID(), title: "Manual", markdown: "Only when requested" };
  await client.saveProject({ ...await client.project(target), summary: "Summary", description: "**Brief**", documents: [doc], plan });
  const overview = await run("project", "info");
  assert.equal(overview.currentMilestone.id, active.id);
  assert.deepEqual(overview.documents, [{ id: doc.id, title: doc.title }]);
  const info = await run("issue", "info", "2");
  assert.equal(info.project.currentMilestone.id, first.id);
  assert.equal(info.project.currentMilestone.progress.total, 1);
  assert.deepEqual(info.project.documents, overview.documents);
  assert.equal(info.project.summary, "Summary");
  assert.equal(info.project.description, "**Brief**");
  assert.deepEqual(info.project.recentUpdates.map((row: { text: string }) => row.text[0]), ["4", "3", "2"]);
  assert.equal(info.project.recentUpdates[0].truncated, true);
  assert.doesNotMatch(JSON.stringify(info), /Other issue|Only when requested|sharedMemory/);
  assert.deepEqual((await run("project", "info", "--full")).documents, [doc]);
});

test("image-heavy plans larger than the writer queue round-trip and still reject stale revisions", async t => {
  const { target, client, run } = await fixture(t, { maxQueueBytes: 128 * 1024 });
  const bytes = Buffer.alloc(360 * 1024);
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", "base64").copy(bytes);
  const image = { mimeType: "image/png" as const, data: bytes.toString("base64") };
  const plan = emptyProjectPlan();
  plan.issues.push({
    id: plan.nextIssue++, title: "Screenshots", description: "![a](abr-image:1)\n![b](abr-image:2)",
    status: "Todo", priority: "None", images: [image, image], labels: [], sessionIds: [], activity: [], relations: [],
  });
  const project = { ...await client.project(target), plan };
  const saved = await client.saveProject(project);
  const detail = await run("issue", "info", "1");
  assert.equal(detail.issue.imageCount, 2);
  assert.equal(detail.issue.images, undefined);
  await assert.rejects(client.saveProject(project), /409/);
  await client.saveProject({ ...saved, summary: "Reviewed" });
  const reopened = await client.project(target);
  assert.equal(reopened.summary, "Reviewed");
  assert.deepEqual(reopened.plan, plan);
});

test("large collections, original issue images and long documents round-trip through incremental saves", async t => {
  const { client, target, input, run } = await fixture(t, { maxQueueBytes: 128 * 1024 });
  const plan = emptyProjectPlan();
  plan.issues = Array.from({ length: 501 }, (_, index) => ({ id: index + 1, title: `Task ${index}`, description: "",
    status: "Todo", priority: "None", labels: [], sessionIds: [], relations: [], activity: [] }));
  plan.nextIssue = 502;
  plan.milestones = Array.from({ length: 65 }, () => ({ id: randomUUID(), title: "Stage" }));
  plan.updates = Array.from({ length: 129 }, () => ({ id: randomUUID(), at: new Date().toISOString(), text: "Update" }));
  plan.resources = Array.from({ length: 33 }, () => ({ title: "Docs", url: "https://example.com/" }));
  const bytes = Buffer.alloc(600 * 1024);
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", "base64").copy(bytes);
  bytes.writeUInt32BE(4096, 16);
  plan.issues[0]!.images = Array.from({ length: 11 }, () => ({ mimeType: "image/png", data: bytes.toString("base64") }));
  const documents = Array.from({ length: 33 }, () => ({ id: randomUUID(), title: "Guide", markdown: "文".repeat(3000) }));
  const base = await client.project(target);
  await client.patchProject(base, { ...base, plan, documents });
  const markdown = "Long document\n".repeat(6000);
  await input(markdown, "project", "document", "create", "Large", "--stdin");
  assert.equal((await run("issue", "create", "Next")).issue.id, 502);
  const saved = await client.project(target);
  assert.deepEqual(saved.documents.at(-1)?.markdown, markdown);
  assert.equal((await run("project", "document", "list")).documents.length, 34);
  assert.deepEqual(saved.plan!.issues[0]!.images, plan.issues[0]!.images);
  assert.deepEqual(saved.plan!.updates, plan.updates);
  assert.deepEqual(saved.plan!.milestones, plan.milestones);
  assert.deepEqual(saved.plan!.resources, plan.resources);
});

test("issue comments and changes both append beyond 100 without losing history", async t => {
  const { run, target, client } = await fixture(t);
  const plan = emptyProjectPlan();
  const at = "2026-01-01T00:00:00Z";
  const activity = Array.from({ length: 100 }, (_, i) => [
    { kind: "comment" as const, text: `Comment ${i}`, at },
    { kind: "change" as const, text: `Change ${i}`, at },
  ]).flat();
  plan.issues.push({ id: plan.nextIssue++, title: "Discussion", description: "", status: "Todo", priority: "None",
    labels: [], sessionIds: [], relations: [], activity });
  await client.saveProject({ ...await client.project(target), plan });
  const posted = await run("issue", "comment", "1", "One more");
  assert.deepEqual(posted.issue.activity.slice(0, -1), activity);
  assert.equal(posted.issue.activity.at(-1).text, "One more");
  await run("issue", "update", "1", "--status", "In review");
  const { issue } = await run("issue", "info", "1");
  assert.deepEqual(issue.activity.slice(0, -1), posted.issue.activity);
  assert.equal(issue.activity.at(-1).text, "Updated status to In review");
});

test("issue title and description edits save silently and mixed edits record only other changes", async t => {
  const { run } = await fixture(t);
  const { issue } = await run("issue", "create", "Build");
  const edited = await run("issue", "update", issue.key, "--title", "Build preview", "--description", "Draft");
  assert.equal(edited.issue.title, "Build preview");
  assert.equal(edited.issue.description, "Draft");
  assert.deepEqual(edited.issue.activity, issue.activity);
  const mixed = await run("issue", "update", issue.key, "--title", "Preview", "--description", "", "--status", "In review");
  assert.equal(mixed.issue.title, "Preview");
  assert.equal(mixed.issue.description, "");
  assert.equal(mixed.issue.activity.length, issue.activity.length + 1);
  assert.equal(mixed.issue.activity.at(-1).text, "Updated status to In review");
});

test("milestones and issues share Web progress, activity and inherited links, without reusing deleted IDs", async t => {
  const { run, target, client } = await fixture(t);
  const { milestone } = await run("milestone", "create", "Beta", "--target-date", "2027-03-03");
  await run("milestone", "create", "Launch");
  await run("milestone", "update", milestone.id, "--position", "2", "--title", "Preview");
  const { issue } = await run("issue", "create", "Ship", "--milestone", milestone.id, "--priority", "High");
  const child = await run("issue", "create", "Build", "--parent", issue.key, "--labels", "cli, web",
    "--session", `${target.machineId}:extension:demo`);
  assert.equal(child.issue.effectiveMilestoneId, milestone.id);
  assert.equal((await run("issue", "list", "--milestone", milestone.id)).issues.length, 2);
  await run("issue", "comment", "2", "Verified");
  await run("issue", "update", child.issue.key, "--status", "Done");
  const { milestones } = await run("milestone", "list");
  assert.equal(milestones[1].title, "Preview");
  assert.deepEqual(milestones[1].progress, { done: 1, total: 1, percent: 100 });
  await assert.rejects(run("issue", "delete", "1"), /--yes/);
  await run("issue", "delete", "1", "--yes");
  const saved = (await client.project(target)).plan!.issues[0]!;
  assert.equal(saved.milestoneId, milestone.id);
  assert.equal(saved.parentId, undefined);
  assert.deepEqual(saved.labels, ["cli", "web"]);
  assert.deepEqual(saved.sessionIds, [`${target.machineId}:extension:demo`]);
  assert.ok(saved.activity.some(entry => entry.kind === "comment" && entry.text === "Verified"));
  await run("milestone", "delete", milestone.id, "--yes");
  assert.equal((await run("issue", "info", "2")).issue.milestoneId, undefined);
  assert.equal((await run("issue", "create", "Next")).issue.id, 3);
});

test("nested issues inherit the nearest milestone and keep it when their parent is deleted", async t => {
  const { run } = await fixture(t);
  const { milestone } = await run("milestone", "create", "Beta");
  const override = (await run("milestone", "create", "Launch")).milestone;
  await run("issue", "create", "Ship", "--milestone", milestone.id);
  await run("issue", "create", "Build", "--parent", "1");
  await run("issue", "create", "Verify", "--parent", "2", "--status", "Done");
  assert.equal((await run("issue", "info", "3")).issue.effectiveMilestoneId, milestone.id);
  assert.deepEqual((await run("milestone", "list")).milestones[0].progress, { done: 1, total: 1, percent: 100 });
  await run("issue", "update", "2", "--milestone", override.id);
  assert.equal((await run("issue", "list", "--milestone", override.id)).issues.length, 2);
  await run("issue", "update", "2", "--milestone", "");
  await run("issue", "delete", "2", "--yes");
  const { issue } = await run("issue", "info", "3");
  assert.equal(issue.parentId, undefined);
  assert.equal(issue.milestoneId, milestone.id);
});

test("issue writes reject cross-project sessions, invalid dependencies and unknown targets without partial changes", async t => {
  const { run, target, other, client } = await fixture(t);
  await run("issue", "create", "First");
  await run("issue", "create", "Second", "--blocked-by", "1");
  await assert.rejects(run("issue", "update", "1", "--blocked-by", "2"), /dependencies/);
  await assert.rejects(run("issue", "update", "1", "--milestone", randomUUID()), /Milestone not found/);
  await assert.rejects(run("issue", "update", "1", "--session", `${other}:extension:demo`), /409/);
  await assert.rejects(run("issue", "update", "OTHER-1", "--status", "Done"), /Issue not found/);
  const saved = await client.project(target);
  assert.equal(saved.revision, 2);
  assert.deepEqual(saved.plan!.issues[0]!.sessionIds, []);
  assert.deepEqual(saved.plan!.issues[1]!.relations, [{ type: "Blocked by", issueId: 1 }]);
});
