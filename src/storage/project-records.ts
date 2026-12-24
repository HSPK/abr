import type { DatabaseSync } from "node:sqlite";
import { projectKey } from "../protocol/favorites.js";
import {
  blankProject, issueSummary, mergeProject, projectHeader, type ProjectChanges, type ProjectPatch, type ProjectSync, type ProjectView,
} from "../protocol/project-changes.js";
import { emptyProjectPlan, issueKey, projectSchema, type Project, type ProjectIssue, type ProjectTarget } from "../protocol/projects.js";
import { issueInfo, readProject, type ProjectRead } from "../protocol/project-context.js";

const collections = [
  ["issues", "issueOrder"], ["documents", "documentOrder"], ["updates", "updateOrder"], ["milestones", "milestoneOrder"],
] as const;

// The original projects table is a read-only rollback snapshot. Import each legacy
// project atomically on first use, including after offline storage compaction.
export const projectTables = `
  CREATE TABLE IF NOT EXISTS project_records (
    project TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL,
    revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project,kind,id,seq)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS project_record_changes ON project_records(project,kind,revision);
`;

export class ProjectRecords {
  private readonly key: string;
  constructor(private db: DatabaseSync, private target: ProjectTarget) {
    this.key = projectKey(target.machineId, target.cwd);
  }

  private transaction<T>(write: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private one(kind: string, id = "") {
    const row = this.db.prepare("SELECT body FROM project_records WHERE project=? AND kind=? AND id=? AND seq=0")
      .get(this.key, kind, id);
    return row && JSON.parse(String(row.body));
  }

  private header(): ReturnType<typeof projectHeader> {
    const current = this.one("header");
    if (current) return current;
    const legacy = this.db.prepare("SELECT body FROM projects WHERE key=?").get(this.key);
    if (!legacy) return projectHeader(blankProject(this.target));
    const project = projectSchema.parse(JSON.parse(String(legacy.body)));
    if (projectKey(project.machineId, project.cwd) !== this.key) throw new Error("Invalid legacy project target.");
    this.transaction(() => {
      if (!this.one("header")) this.replace(project);
    });
    return this.one("header");
  }

  private list<T>(kind: string, id: string): T[] {
    return this.db.prepare("SELECT body FROM project_records WHERE project=? AND kind=? AND id=? ORDER BY seq")
      .all(this.key, kind, id).map(row => JSON.parse(String(row.body)));
  }

  private detail(issue: ProjectIssue, images: boolean) {
    const id = String(issue.id);
    issue.activity = this.list("activity", id);
    if (images) {
      const originals = this.list<NonNullable<ProjectIssue["images"]>[number]>("images", id);
      if (originals.length) issue.images = originals;
    }
  }

  sync(view: ProjectView): ProjectSync {
    const header = this.header();
    const since = view.since ?? -1;
    const changes: ProjectChanges = {};
    if (view.commentTarget) {
      const id = Number(view.commentTarget.split("-").at(-1));
      if (Number.isSafeInteger(id) && (view.commentTarget === String(id) || view.commentTarget === issueKey(this.target, id))) {
        const issue = this.one("issues", String(id));
        if (issue) changes.issues = [issue];
      }
      return { ...header, changes };
    }
    let tail: ProjectSync["tail"];
    const rows = this.db.prepare("SELECT body FROM project_records WHERE project=? AND kind=? AND revision>?");
    for (const [name, order] of collections) {
      const items = rows.all(this.key, name, since);
      if (items.length) Object.assign(changes, { [name]: items.map(row => JSON.parse(String(row.body))) });
      const sorted = rows.get(this.key, order, since);
      if (sorted) changes[order] = JSON.parse(String(sorted.body));
    }
    const resources = rows.get(this.key, "resources", since);
    if (resources) changes.resources = JSON.parse(String(resources.body));
    if (view.issue) {
      let issue = changes.issues?.find(item => item.id === view.issue);
      if (!issue && view.includeDetail) {
        issue = this.one("issues", String(view.issue));
        if (issue) (changes.issues ??= []).push(issue);
      }
      if (issue && since >= 0 && !view.includeDetail && !changes.issueOrder) {
        const id = String(issue.id);
        const keepImages = !this.db.prepare("SELECT 1 FROM project_records WHERE project=? AND kind='imageVersion' AND id=? AND revision>?")
          .get(this.key, id, since);
        issue.activity = this.db.prepare("SELECT body FROM project_records WHERE project=? AND kind='activity' AND id=? AND revision>? ORDER BY seq")
          .all(this.key, id, since).map(row => JSON.parse(String(row.body)));
        if (!keepImages) {
          const images = this.list<NonNullable<ProjectIssue["images"]>[number]>("images", id);
          if (images.length) issue.images = images;
        }
        tail = { id: issue.id, from: since, keepImages };
      } else if (issue) this.detail(issue, true);
    }
    if (view.document) {
      let doc = changes.documents?.find(item => item.id === view.document);
      if (!doc && view.includeDetail) {
        doc = this.one("documents", view.document);
        if (doc) (changes.documents ??= []).push(doc);
      }
      if (doc) doc.markdown = this.one("markdown", doc.id);
    }
    return { ...header, changes, tail };
  }

  index() { return mergeProject(blankProject(this.target), this.sync({})); }

  // A comment does not touch the graph. Read just the issue summary and append
  // to its journal, still comparing the project revision inside the transaction.
  appendOnly(input: ProjectPatch) {
    const { patch, ...header } = input;
    const current = this.header();
    if (current.revision !== header.revision || !current.plan || !patch.append?.length ||
        Object.entries(patch).some(([key, value]) => key !== "append" && key !== "returnIssue" && value !== undefined) ||
        JSON.stringify(current) !== JSON.stringify(header)) return;
    const issues: ProjectIssue[] = [];
    for (const { id, entries } of patch.append) {
      const row: ProjectIssue | undefined = this.one("issues", String(id));
      if (!row) return;
      issues.push({ ...row, activity: [...row.activity, ...entries] });
    }
    const previous = blankProject(this.target);
    previous.revision = header.revision;
    const project = mergeProject(previous, { ...header, revision: header.revision + 1, changes: { issues } });
    return this.save(project, previous, patch) ? project.revision : undefined;
  }

  full() {
    const project = this.index();
    for (const doc of project.documents) doc.markdown = this.one("markdown", doc.id);
    for (const issue of project.plan?.issues ?? []) this.detail(issue, true);
    return projectSchema.parse(project);
  }

  issueReceipt(id: number) {
    const item: ProjectIssue | undefined = this.one("issues", String(id));
    if (!item) return;
    const issues = [item];
    let parent = item.parentId;
    while (parent) {
      const row: ProjectIssue = this.one("issues", String(parent));
      issues.push(row);
      parent = row.milestoneId ? undefined : row.parentId;
    }
    const issue = issueInfo({ ...blankProject(this.target), plan: { ...emptyProjectPlan(), issues } }, item);
    this.issueContent(issue);
    return issue;
  }

  private issueContent(issue: ProjectIssue & { imageCount: number }) {
    this.detail(issue, false);
    issue.imageCount = Number(this.db.prepare("SELECT count(*) AS n FROM project_records WHERE project=? AND kind='images' AND id=?")
      .get(this.key, String(issue.id))!.n);
  }

  read(query: ProjectRead["query"]) {
    const header = this.header();
    if (query.kind === "document") {
      const doc = this.one("documents", query.id);
      if (!doc) return;
      doc.markdown = this.one("markdown", query.id);
      return readProject({ ...blankProject(this.target), revision: header.revision, documents: [doc] }, query);
    }
    if (query.kind === "documents") {
      const order: string[] = this.one("documentOrder") ?? [];
      const documents = order.map(id => this.one("documents", id));
      const body = this.db.prepare("SELECT body FROM project_records WHERE project=? AND kind='markdown' AND id=?");
      return readProject({ ...blankProject(this.target), revision: header.revision, documents }, query,
        doc => JSON.parse(String(body.get(this.key, doc.id)!.body)));
    }
    const reply = readProject(this.index(), query);
    if (reply?.result.kind === "issue") this.issueContent(reply.result.issue);
    return reply;
  }

  private writer(revision: number) {
    const statement = this.db.prepare(`INSERT INTO project_records(project,kind,id,seq,revision,body) VALUES(?,?,?,?,?,?)
      ON CONFLICT(project,kind,id,seq) DO UPDATE SET revision=excluded.revision,body=excluded.body`);
    return (kind: string, value: unknown, id = "", seq = 0) =>
      statement.run(this.key, kind, id, seq, revision, JSON.stringify(value));
  }

  private replace(project: Project) {
    this.db.prepare("DELETE FROM project_records WHERE project=?").run(this.key);
    const put = this.writer(project.revision);
    put("header", projectHeader(project));
    for (const [name, order] of collections) {
      const rows = name === "documents" ? project.documents : project.plan?.[name] ?? [];
      put(order, rows.map(item => item.id));
    }
    if (project.plan) put("resources", project.plan.resources);
    for (const row of project.plan?.milestones ?? []) put("milestones", row, row.id);
    for (const row of project.plan?.updates ?? []) put("updates", row, row.id);
    for (const doc of project.documents) {
      put("documents", { ...doc, markdown: "" }, doc.id);
      put("markdown", doc.markdown, doc.id);
    }
    for (const issue of project.plan?.issues ?? []) {
      const id = String(issue.id);
      put("issues", issueSummary(issue), id);
      issue.activity.forEach((entry, i) => put("activity", entry, id, i));
      issue.images?.forEach((image, i) => put("images", image, id, i));
    }
  }

  private currentRevision() { return Number(this.one("header")?.revision ?? 0); }

  save(project: Project, previous: Project, patch?: ProjectPatch["patch"]) {
    return this.transaction(() => {
      if (this.currentRevision() !== previous.revision) return false;
      if (!patch) this.replace(project);
      else this.writeChanges(project, previous, patch);
      return true;
    });
  }

  private writeChanges(project: Project, previous: Project, patch: ProjectPatch["patch"]) {
    const put = this.writer(project.revision);
    put("header", projectHeader(project));
    const remove = this.db.prepare("DELETE FROM project_records WHERE project=? AND kind=? AND id=?");
    for (const [name, order] of collections) {
      if (!patch[order]) continue;
      const before = name === "documents" ? previous.documents : previous.plan?.[name] ?? [];
      const ids = new Set<string | number>(patch[order]);
      for (const row of before) {
        if (ids.has(row.id)) continue;
        const id = String(row.id);
        remove.run(this.key, name, id);
        if (name === "documents") remove.run(this.key, "markdown", id);
        if (name === "issues") {
          remove.run(this.key, "activity", id);
          remove.run(this.key, "images", id);
          remove.run(this.key, "imageVersion", id);
        }
      }
      put(order, patch[order]);
    }
    if (patch.resources) put("resources", patch.resources);
    for (const row of patch.milestones ?? []) put("milestones", row, row.id);
    for (const row of patch.updates ?? []) put("updates", row, row.id);
    for (const doc of patch.documents ?? []) {
      put("documents", { ...doc, markdown: "" }, doc.id);
      put("markdown", doc.markdown, doc.id);
    }
    const changes = new Map(patch.issues?.map(row => [row.id, row]));
    const additions = new Map(patch.append?.map(row => [row.id, row.entries]));
    const clear = new Set(patch.clearImages);
    const tail = this.db.prepare("SELECT max(seq) AS last FROM project_records WHERE project=? AND kind='activity' AND id=?");
    for (const issue of project.plan?.issues ?? []) {
      const row = changes.get(issue.id), added = additions.get(issue.id);
      if (!row && !added) continue;
      const id = String(issue.id);
      put("issues", issueSummary(issue), id);
      const entries = added ?? row?.activity;
      if (entries?.length) {
        const start = Number(tail.get(this.key, id)!.last ?? -1) + 1;
        entries.forEach((entry, i) => put("activity", entry, id, start + i));
      }
      if (row?.images || clear.has(issue.id)) {
        put("imageVersion", project.revision, id);
        remove.run(this.key, "images", id);
        row?.images?.forEach((image, i) => put("images", image, id, i));
      }
    }
  }
}
