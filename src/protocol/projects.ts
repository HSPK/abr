import { z } from "zod";
import { binaryBytes, imageInfo } from "../../extensions/copilot/image-input.mjs";
import { projectPath } from "./favorites.js";

export const projectTargetSchema = z.object({
  machineId: z.string().min(1).max(128),
  cwd: z.string().min(1).max(4096).transform(projectPath),
}).strict();
export const projectStatuses = ["Planned", "In progress", "Paused", "Completed", "Canceled"] as const;
export const projectHealth = ["On track", "At risk", "Off track"] as const;
export const issueStatuses = ["Backlog", "Todo", "In progress", "In review", "Done", "Canceled"] as const;
export const issuePriorities = ["None", "Urgent", "High", "Medium", "Low"] as const;
export const issueRelations = ["Blocked by", "Related", "Duplicate"] as const;
const title = z.string().trim().min(1).max(160).regex(/^[^\u0000-\u001f\u007f]+$/);
const issueId = z.number().int().positive();
export const issueSessionLinkSchema = projectTargetSchema.extend({
  issueId, sessionId: z.string().min(1).max(512), generation: z.string().min(1).max(128),
});
export type IssueSessionLink = z.infer<typeof issueSessionLinkSchema>;
export const issueSessionReceiptSchema = issueSessionLinkSchema.extend({
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
});
const health = z.enum(projectHealth).optional();
const resourceUrl = z.url({ protocol: /^https?$/ }).max(2048).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
}, "Use an HTTP or HTTPS URL without credentials.");
const milestoneSchema = z.object({
  id: z.uuid(), title, description: z.string().max(4096).optional(), targetDate: z.iso.date().optional(),
}).strict();
const updateSchema = z.object({
  id: z.uuid(), at: z.iso.datetime(), text: z.string().trim().min(1).max(8192), health,
}).strict();
const activityEntrySchema = z.object({
  at: z.iso.datetime(), text: z.string().trim().min(1).max(4096), kind: z.enum(["comment", "change"]),
}).strict();
// Issue originals are not command attachments. Apply adapter budgets only at handoff.
export const issueImageSchema = z.object({
  mimeType: z.enum(["image/png", "image/jpeg"]), data: z.string(),
  name: z.string().min(1).max(128).regex(/^[^\u0000-\u001f\u007f/\\]+$/).optional(),
}).strict().refine(image => {
  try {
    const binary = atob(image.data);
    const info = imageInfo(binaryBytes(binary));
    return info?.mimeType === image.mimeType && !!info.width && !!info.height && btoa(binary) === image.data;
  } catch { return false; }
}, "Invalid issue image.");

export const projectIssueSchema = z.object({
  id: issueId, title, description: z.string().max(32768), status: z.enum(issueStatuses), priority: z.enum(issuePriorities),
  images: z.array(issueImageSchema).min(1).optional(),
  labels: z.array(title.max(40)).max(20), parentId: issueId.optional(), milestoneId: z.uuid().optional(),
  dueDate: z.iso.date().optional(), sessionIds: z.array(z.string().min(1).max(512)).max(64),
  leadSessionId: z.string().min(1).max(512).optional(),
  relations: z.array(z.object({ type: z.enum(issueRelations), issueId }).strict()).max(64),
  activity: z.array(activityEntrySchema),
}).strict();
export type ProjectIssue = z.infer<typeof projectIssueSchema>;
export type ProjectMilestone = z.infer<typeof milestoneSchema>;
export type ProjectUpdate = z.infer<typeof updateSchema>;

// Before explicit ownership, the last linked session was the assigned agent.
export function issueLead(issue: ProjectIssue | undefined) {
  return issue?.leadSessionId ?? issue?.sessionIds.at(-1);
}

export function changeIssueSession(issue: ProjectIssue, action: "link" | "lead" | "unlink", id: string): ProjectIssue {
  const lead = issueLead(issue);
  const linked = issue.sessionIds.includes(id);
  if (action === "link") {
    if (linked) return issue;
    return { ...issue, sessionIds: [...issue.sessionIds, id], leadSessionId: lead ?? id };
  }
  if (!linked) throw new Error("Session is not linked to this issue.");
  if (action === "lead") return lead === id ? issue : { ...issue, leadSessionId: id };
  if (id === lead && issue.sessionIds.length > 1) throw new Error("Make a collaborator the lead before unlinking the current lead.");
  const next = { ...issue, sessionIds: issue.sessionIds.filter(item => item !== id) };
  if (!next.sessionIds.length) delete next.leadSessionId;
  else next.leadSessionId = lead;
  return next;
}

function validLinks(issues: ProjectIssue[], milestones: ProjectMilestone[], nextIssue: number) {
  const ids = new Set(issues.map(item => item.id));
  const stages = new Set(milestones.map(item => item.id));
  if (ids.size !== issues.length || stages.size !== milestones.length) return false;
  const parents = new Map<number, number[]>();
  const blocked = new Map<number, number[]>();
  for (const item of issues) {
    if (item.id >= nextIssue || item.milestoneId && !stages.has(item.milestoneId) ||
        item.leadSessionId && !item.sessionIds.includes(item.leadSessionId) ||
        item.parentId && !ids.has(item.parentId) ||
        new Set(item.sessionIds).size !== item.sessionIds.length || new Set(item.labels).size !== item.labels.length ||
        new Set(item.relations.map(link => link.issueId)).size !== item.relations.length) return false;
    if (item.parentId) parents.set(item.id, [item.parentId]);
    const dependencies: number[] = [];
    for (const link of item.relations) {
      if (!ids.has(link.issueId) || link.issueId === item.id) return false;
      if (link.type === "Blocked by") dependencies.push(link.issueId);
    }
    blocked.set(item.id, dependencies);
  }
  return acyclic(parents) && acyclic(blocked);
}

function acyclic(edges: Map<number, number[]>) {
  const incoming = new Map<number, number>();
  for (const targets of edges.values()) {
    for (const id of targets) incoming.set(id, (incoming.get(id) ?? 0) + 1);
  }
  const queue = [...edges.keys()].filter(id => !incoming.has(id));
  for (const source of queue) {
    for (const id of edges.get(source) ?? []) {
      const remaining = incoming.get(id)! - 1;
      if (remaining) incoming.set(id, remaining);
      else { incoming.delete(id); queue.push(id); }
    }
  }
  return !incoming.size;
}

export const projectPlanSchema = z.object({
  nextIssue: issueId, issues: z.array(projectIssueSchema), milestones: z.array(milestoneSchema),
  updates: z.array(updateSchema), health, targetDate: z.iso.date().optional(),
  resources: z.array(z.object({ title, url: resourceUrl }).strict()),
}).strict().refine(plan => new Set(plan.updates.map(update => update.id)).size === plan.updates.length &&
  validLinks(plan.issues, plan.milestones, plan.nextIssue), "Check issue hierarchy, dependencies, lead and milestone links.");
export type ProjectPlan = z.infer<typeof projectPlanSchema>;

export function emptyProjectPlan(): ProjectPlan {
  return { nextIssue: 1, issues: [], milestones: [], updates: [], resources: [] };
}

export function issueKey(project: ProjectTarget, id: number) {
  const name = projectPath(project.cwd).split(/[\\/]/).pop() ?? "";
  const prefix = name.replace(/[^a-z0-9]/gi, "").slice(0, 8).toUpperCase();
  return `${prefix || "ISSUE"}-${id}`;
}

export function effectiveMilestone(issue: ProjectIssue | undefined, byId: ReadonlyMap<number, ProjectIssue> | undefined) {
  while (issue?.parentId && !issue.milestoneId) issue = byId?.get(issue.parentId);
  return issue?.milestoneId;
}

export function recordActivity(issue: ProjectIssue, text: string, kind: "comment" | "change" = "change"): ProjectIssue {
  const activity = [...issue.activity, { at: new Date().toISOString(), kind, text }];
  return { ...issue, activity };
}

export function recordIssueUpdate(issue: ProjectIssue, changed: readonly (keyof ProjectIssue)[],
  labels: Partial<Record<keyof ProjectIssue, string>> = {}): ProjectIssue {
  const note = changed.filter(key => key !== "title" && key !== "description" && key !== "images")
    .map(key => key === "status" || key === "priority" ? `${key} to ${issue[key]}` : labels[key] ?? key)
    .join(", ");
  return note ? recordActivity(issue, `Updated ${note}`) : issue;
}

export function removeIssue(plan: ProjectPlan, id: number, key: string): ProjectPlan {
  const byId = new Map(plan.issues.map(item => [item.id, item]));
  const inherited = effectiveMilestone(byId.get(id), byId);
  const issues = plan.issues.filter(item => item.id !== id).map(item => {
    const relations = item.relations.filter(link => link.issueId !== id);
    if (item.parentId !== id && relations.length === item.relations.length) return item;
    return recordActivity({
      ...item, relations,
      ...(item.parentId === id && { parentId: undefined, milestoneId: item.milestoneId ?? inherited }),
    }, `${key} was deleted`);
  });
  return { ...plan, issues };
}

export function removeMilestone(plan: ProjectPlan, id: string): ProjectPlan {
  const milestones = plan.milestones.filter(item => item.id !== id);
  const issues = plan.issues.map(issue => issue.milestoneId === id ? { ...issue, milestoneId: undefined } : issue);
  return { ...plan, milestones, issues };
}

export function issueScope(plan: ProjectPlan, id?: string) {
  const parents = new Map(plan.issues.map(issue => [issue.id, issue]));
  const hasChildren = new Set(plan.issues.map(issue => issue.parentId));
  return plan.issues.filter(issue => {
    if (hasChildren.has(issue.id) || issue.status === "Canceled") return false;
    return !id || effectiveMilestone(issue, parents) === id;
  });
}

export function milestoneProgress(plan: ProjectPlan, id?: string) {
  const scope = issueScope(plan, id);
  const total = scope.length, done = scope.filter(issue => issue.status === "Done").length;
  return { done, total, percent: total ? Math.round(done / total * 100) : 0 };
}
export const projectDocumentSchema = z.object({
  id: z.string().uuid(),
  title: z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/),
  markdown: z.string(),
}).strict();
export const projectSchema = projectTargetSchema.extend({
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
  summary: z.string().trim().max(280).regex(/^[^\r\n]*$/).optional(),
  description: z.string().max(8192).optional(),
  priority: z.enum(issuePriorities).optional(),
  status: z.enum(projectStatuses),
  progress: z.number().int().min(0).max(100),
  plan: projectPlanSchema.optional(),
  documents: z.array(projectDocumentSchema).refine(docs => new Set(docs.map(doc => doc.id)).size === docs.length),
});

export type ProjectTarget = z.infer<typeof projectTargetSchema>;
export type Project = z.infer<typeof projectSchema>;
export type ProjectDocument = z.infer<typeof projectDocumentSchema>;
