import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Option, type Command } from "commander";
import { projectKey, projectPath } from "../protocol/favorites.js";
import {
  effectiveMilestone, emptyProjectPlan, issueKey, issuePriorities, issueStatuses, milestoneProgress,
  projectHealth, projectStatuses, recordActivity, removeIssue, removeMilestone,
  type Project, type ProjectIssue, type ProjectMilestone, type ProjectPlan, type ProjectTarget,
} from "../protocol/projects.js";
import { loadConfig } from "../shared/config.js";
import { display, integer, type ClientFactory, type ClientOptions } from "./resource-cli.js";

interface Options extends ClientOptions {
  machine?: string; cwd?: string; revision?: number; full?: boolean;
  title?: string; description?: string; summary?: string; targetDate?: string; position?: number; progress?: number;
  priority?: ProjectIssue["priority"]; health?: ProjectPlan["health"] | "none";
  milestone?: string; parent?: string; labels?: string; dueDate?: string;
  session?: string; unlinkSession?: string; blockedBy?: string; related?: string; duplicate?: string; unlink?: string;
}

function overview(project: Project) {
  const { plan = emptyProjectPlan(), documents, ...fields } = project;
  return {
    ...fields, health: plan.health, targetDate: plan.targetDate, issueProgress: milestoneProgress(plan),
    milestones: plan.milestones.length, issues: plan.issues.length, latestUpdate: plan.updates[0],
    documents: documents.map(({ id, title }) => ({ id, title })), resources: plan.resources,
  };
}

function milestone(plan: ProjectPlan, id: string) {
  const item = plan.milestones.find(item => item.id === id);
  if (!item) throw new Error("Milestone not found. Use the ID from `abr milestone list`.");
  return item;
}

function milestoneInfo(plan: ProjectPlan, item: ProjectMilestone) {
  return { ...item, progress: milestoneProgress(plan, item.id) };
}

function findIssue(project: Project, id: string) {
  const item = project.plan?.issues.find(item => String(item.id) === id || issueKey(project, item.id) === id);
  if (!item) throw new Error("Issue not found. Use the number or key from `abr issue list`.");
  return item;
}

function issueInfo(project: Project, item: ProjectIssue) {
  const { images, ...fields } = item;
  const parent = item.parentId ? project.plan?.issues.find(issue => issue.id === item.parentId) : undefined;
  return { ...fields, key: issueKey(project, item.id), effectiveMilestoneId: effectiveMilestone(item, parent),
    imageCount: images?.length ?? 0 };
}

function editIssue(project: Project, item: ProjectIssue, options: Options & { status?: ProjectIssue["status"] }) {
  const next = { ...item };
  if (options.title !== undefined) next.title = options.title.trim();
  if (options.description !== undefined) next.description = options.description;
  if (options.status) next.status = options.status;
  if (options.priority) next.priority = options.priority;
  if (options.labels !== undefined) next.labels = options.labels.split(",").map(s => s.trim()).filter(Boolean);
  if (options.dueDate !== undefined) next.dueDate = options.dueDate || undefined;
  if (options.parent !== undefined) next.parentId = options.parent ? findIssue(project, options.parent).id : undefined;
  if (options.milestone !== undefined) next.milestoneId = options.milestone ? milestone(project.plan!, options.milestone).id : undefined;
  if (options.session !== undefined) next.sessionIds = [...new Set([...next.sessionIds, options.session])];
  if (options.unlinkSession !== undefined) {
    if (!next.sessionIds.includes(options.unlinkSession)) throw new Error("Session is not linked");
    next.sessionIds = next.sessionIds.filter(id => id !== options.unlinkSession);
  }
  for (const [id, type] of [[options.blockedBy, "Blocked by"], [options.related, "Related"],
    [options.duplicate, "Duplicate"], [options.unlink, undefined]] as const) {
    if (id === undefined) continue;
    const issueId = findIssue(project, id).id;
    next.relations = next.relations.filter(link => link.issueId !== issueId);
    if (type) next.relations.push({ issueId, type });
  }
  return next;
}

type View = (project: Project) => object;
type Read = (project: Project, options: Options, ...args: string[]) => object;
type Edit = (project: Project, options: Options, ...args: string[]) => View;

export function registerProjectCommands(program: Command, clientFor: ClientFactory) {
  function group(name: string, description: string) {
    return program.command(name).description(description)
      .option("--server <url>", "Server origin").option("--token-file <path>", "Access token file")
      .option("--machine <id>", "Exact machine ID (default: configured machine)")
      .option("--cwd <path>", "Exact project directory (default: current directory)");
  }
  const projects = group("project", "Project overview and progress updates");
  const milestones = group("milestone", "Project milestones and progress");
  const issues = group("issue", "Project issues, links and comments");

  projects.command("list").description("List recorded project directories across machines")
    .option("--json", "Output JSON").action(async (_, command: Command) => {
      const options = command.optsWithGlobals<Options>();
      const targets = new Map<string, ProjectTarget>();
      for (const { machineId, cwd, adapter } of await (await clientFor(options)).sessions()) {
        if (adapter !== "extension" || options.machine !== undefined && machineId !== options.machine ||
            options.cwd !== undefined && projectPath(cwd) !== projectPath(options.cwd)) continue;
        targets.set(projectKey(machineId, cwd), { machineId, cwd: projectPath(cwd) });
      }
      display("Projects", { projects: [...targets.values()] }, options.json);
    });

  function read(command: Command, view: Read) {
    operation(command, (_, options, ...args) => project => view(project, options, ...args), false);
  }
  function edit(command: Command, handle: Edit) {
    command.option("--revision <n>", "Require this project revision", integer);
    operation(command, handle, true);
  }
  function operation(command: Command, handle: Edit, write: boolean) {
    command.option("--json", "Output JSON").action(async () => {
      const options = command.optsWithGlobals<Options>();
      const machineId = options.machine ?? (await loadConfig()).machineId;
      const client = await clientFor(options);
      const project = await client.project({ machineId, cwd: options.cwd ?? process.cwd() });
      if (options.revision !== undefined && options.revision !== project.revision) {
        throw new Error(`Project changed (revision ${project.revision}). Read it again before editing.`);
      }
      const view = handle(project, options, ...command.processedArgs);
      const result = write ? await client.saveProject(project) : project;
      display(command.description(), { machineId: result.machineId, cwd: result.cwd, revision: result.revision,
        ...view(result) }, options.json);
    });
  }

  const health = () => new Option("--health <health>", "Project health").choices([...projectHealth, "none"]);
  const priority = () => new Option("--priority <priority>", "Priority").choices(issuePriorities);
  const date = () => new Option("--target-date <date>", "Target YYYY-MM-DD (empty clears)");
  read(projects.command("info").description("Show project overview").option("--full", "Include the full plan, images and documents"),
    (project, options) => options.full ? project : overview(project));
  edit(projects.command("update").description("Update project properties")
    .option("--summary <text>", "Short summary").option("--description <markdown>", "Project description")
    .option("--progress <percent>", "Stored project progress (0-100), separate from issue completion", integer)
    .addOption(new Option("--status <status>", "Project status").choices(projectStatuses))
    .addOption(priority()).addOption(health()).addOption(date()),
  (project, options: Options & { status?: Project["status"] }) => {
    if ([options.summary, options.description, options.status, options.priority, options.progress, options.health, options.targetDate]
      .every(value => value === undefined)) throw new Error("Specify a project property to update");
    if (options.summary !== undefined) project.summary = options.summary || undefined;
    if (options.description !== undefined) project.description = options.description || undefined;
    if (options.status) project.status = options.status;
    if (options.progress !== undefined) project.progress = options.progress;
    if (options.priority) project.priority = options.priority;
    if (options.health || options.targetDate !== undefined) {
      const plan = project.plan ??= emptyProjectPlan();
      if (options.health) plan.health = options.health === "none" ? undefined : options.health;
      if (options.targetDate !== undefined) plan.targetDate = options.targetDate || undefined;
    }
    return overview;
  });
  edit(projects.command("note <text>").description("Post a progress update").addOption(health()),
    (project, options, text) => {
      const plan = project.plan ??= emptyProjectPlan();
      if (options.health) plan.health = options.health === "none" ? undefined : options.health;
      plan.updates.unshift({ id: randomUUID(), text, at: new Date().toISOString(), health: plan.health });
      return saved => ({ update: saved.plan!.updates[0] });
    });
  read(projects.command("activity").description("List project updates"), project => ({ updates: project.plan?.updates ?? [] }));

  read(milestones.command("list").description("List milestones in project order"), ({ plan = emptyProjectPlan() }) =>
    ({ milestones: plan.milestones.map(item => milestoneInfo(plan, item)) }));
  read(milestones.command("info <id>").description("Show milestone"), ({ plan = emptyProjectPlan() }, _, id) =>
    ({ milestone: milestoneInfo(plan, milestone(plan, id)) }));
  for (const create of [true, false]) {
    const command = create ? milestones.command("create <title>").description("Create milestone")
      : milestones.command("update <id>").description("Update milestone").option("--title <title>", "New title");
    edit(command.option("--description <text>", "Milestone description").addOption(date())
      .option("--position <n>", "Position in project order, starting at 1", integer), (project, options, arg) => {
      const plan = project.plan ??= emptyProjectPlan();
      const item = create ? { id: randomUUID(), title: arg } : milestone(plan, arg);
      if (!create && options.title === undefined && options.description === undefined &&
          options.targetDate === undefined && options.position === undefined) throw new Error("Specify a milestone property to update");
      if (options.title !== undefined) item.title = options.title;
      if (options.description !== undefined) item.description = options.description || undefined;
      if (options.targetDate !== undefined) item.targetDate = options.targetDate || undefined;
      if (create) plan.milestones.push(item);
      if (options.position !== undefined) {
        if (!options.position || options.position > plan.milestones.length) throw new Error("Invalid milestone position");
        plan.milestones.splice(plan.milestones.indexOf(item), 1);
        plan.milestones.splice(options.position - 1, 0, item);
      }
      return saved => ({ milestone: milestoneInfo(saved.plan!, milestone(saved.plan!, item.id)) });
    });
  }
  edit(milestones.command("delete <id>").description("Delete milestone and unassign its issues")
    .requiredOption("--yes", "Confirm deletion"), (project, _, id) => {
    const plan = project.plan ?? emptyProjectPlan();
    project.plan = removeMilestone(plan, milestone(plan, id).id);
    return () => ({ deleted: id });
  });

  const status = () => new Option("--status <status>", "Issue status").choices(issueStatuses);
  read(issues.command("list").description("List issues").addOption(status())
    .option("--milestone <id>", "Include inherited milestone assignments").option("--session <id>", "Linked session ID"),
  (project, options: Options & { status?: ProjectIssue["status"] }) => {
    const plan = project.plan ?? emptyProjectPlan();
    if (options.milestone !== undefined) milestone(plan, options.milestone);
    const byId = new Map(plan.issues.map(item => [item.id, item]));
    const rows = plan.issues.flatMap(item => {
      const milestoneId = effectiveMilestone(item, item.parentId ? byId.get(item.parentId) : undefined);
      if (options.status && item.status !== options.status || options.milestone && milestoneId !== options.milestone ||
          options.session !== undefined && !item.sessionIds.includes(options.session)) return [];
      const { id, title, status, priority, labels, parentId, dueDate } = item;
      return [{ id, key: issueKey(project, id), title, status, priority, labels, parentId, milestoneId, dueDate }];
    });
    return { issues: rows };
  });
  const detail = (id: string): View => project => ({ issue: issueInfo(project, findIssue(project, id)) });
  read(issues.command("info <issue>").description("Show issue by number or key"), (project, _, id) => detail(id)(project));
  for (const create of [true, false]) {
    const command = create ? issues.command("create <title>").description("Create issue")
      : issues.command("update <issue>").description("Update issue").option("--title <title>", "New title")
        .option("--unlink-session <id>", "Unlink this session").option("--unlink <issue>", "Remove this issue relation");
    edit(command.addOption(status()).addOption(priority()).option("--description <markdown>", "Issue description")
      .option("--labels <list>", "Replace comma-separated labels (empty clears)")
      .option("--milestone <id>", "Milestone ID (empty inherits)").option("--parent <issue>", "Parent issue (empty clears)")
      .option("--due-date <date>", "Due YYYY-MM-DD (empty clears)").option("--session <id>", "Link a full session ID")
      .option("--blocked-by <issue>", "Set a blocker").option("--related <issue>", "Link a related issue")
      .option("--duplicate <issue>", "Mark as duplicate of another issue"), (project, options, arg) => {
      const plan = project.plan ??= emptyProjectPlan();
      const original: ProjectIssue = create ? { id: plan.nextIssue++, title: arg, description: "", status: "Todo",
        priority: "None", labels: [], sessionIds: [], relations: [], activity: [] } : findIssue(project, arg);
      const next = editIssue(project, original, options);
      const changed = (Object.keys(next) as (keyof ProjectIssue)[]).filter(key => !isDeepStrictEqual(next[key], original[key]));
      if (!create && !changed.length) throw new Error("No issue properties changed");
      const note = changed.map(key => key === "status" || key === "priority" ? `${key} to ${next[key]}` : key).join(", ");
      const item = recordActivity(next, create ? "Created issue" : `Updated ${note}`);
      if (create) plan.issues.push(item);
      else plan.issues[plan.issues.indexOf(original)] = item;
      return detail(String(item.id));
    });
  }
  edit(issues.command("comment <issue> <text>").description("Add a comment"), (project, _, id, text) => {
    const item = findIssue(project, id);
    const next = recordActivity(item, text, "comment");
    if (item === next) throw new Error("Comment limit reached");
    const items = project.plan!.issues;
    items[items.indexOf(item)] = next;
    return detail(id);
  });
  edit(issues.command("delete <issue>").description("Delete issue and clean up links")
    .requiredOption("--yes", "Confirm deletion"), (project, _, arg) => {
    const { id } = findIssue(project, arg);
    project.plan = removeIssue(project.plan!, id, issueKey(project, id));
    return () => ({ deleted: id });
  });
}
