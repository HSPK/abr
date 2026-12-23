import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AbrClient } from "../../dist/client.js";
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
  for (const id of [machineId, other]) {
    service.store.putSession({
      machineId: id, id: `${id}:extension:demo`, nativeSessionId: "demo", adapter: "extension",
      generation: "test", title: "Example", cwd: home, connected: false, activity: "idle",
      capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, updatedAt: new Date().toISOString(),
    });
  }
  await service.store.flush();
  const run = async (...args: string[]) => {
    const { stdout } = await execute(process.execPath, [cli, ...args, "--server", url, "--json"],
      { cwd: home, env: { ...process.env, ABR_HOME: home, ABR_SERVER_TOKEN: token } });
    return JSON.parse(stdout);
  };
  return { run, target, other, client: new AbrClient(url, token) };
}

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

test("image-heavy plans larger than the writer queue round-trip and still reject stale revisions", async t => {
  const { target, client } = await fixture(t, { maxQueueBytes: 128 * 1024 });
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
  await assert.rejects(client.saveProject(project), /409/);
  await client.saveProject({ ...saved, summary: "Reviewed" });
  const reopened = await client.project(target);
  assert.equal(reopened.summary, "Reviewed");
  assert.deepEqual(reopened.plan, plan);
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
