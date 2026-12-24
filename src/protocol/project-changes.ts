import { z } from "zod";
import {
  projectDocumentSchema, projectIssueSchema, projectPlanSchema, projectSchema, projectTargetSchema,
  type Project, type ProjectIssue, type ProjectPlan, type ProjectTarget,
} from "./projects.js";

const plan = projectPlanSchema.shape;
const revision = projectSchema.shape.revision;
const issueId = projectIssueSchema.shape.id;
const ids = z.array(z.uuid());
export const projectVersionSchema = projectTargetSchema.extend({ revision });
export const projectViewSchema = z.object({
  since: revision.optional(), issue: issueId.optional(), document: z.uuid().optional(),
  includeDetail: z.boolean().optional(), commentTarget: z.string().min(1).max(32).optional(),
}).strict();
export type ProjectView = z.infer<typeof projectViewSchema>;

const headerSchema = projectSchema.omit({ documents: true, plan: true }).extend({
  plan: z.object({ nextIssue: plan.nextIssue, health: plan.health, targetDate: plan.targetDate }).strict().optional(),
}).strict();
export function projectHeader(project: Project) {
  const { documents, plan, ...header } = project;
  return { ...header, plan: plan && { nextIssue: plan.nextIssue, health: plan.health, targetDate: plan.targetDate } };
}

// Orders travel only when membership or order changes. A missing collection means unchanged.
export const projectChangesSchema = z.object({
  documents: z.array(projectDocumentSchema).optional(), documentOrder: ids.optional(),
  milestones: plan.milestones.optional(), milestoneOrder: ids.optional(),
  updates: plan.updates.optional(), updateOrder: ids.optional(),
  issues: plan.issues.optional(), issueOrder: z.array(issueId).optional(),
  resources: plan.resources.optional(),
}).strict();
export const projectPatchSchema = headerSchema.extend({
  patch: projectChangesSchema.extend({
    append: z.array(z.object({ id: issueId, entries: projectIssueSchema.shape.activity.min(1) }).strict()).optional(),
    clearImages: z.array(issueId).optional(),
    returnIssue: issueId.optional(),
  }),
});
export const projectSyncSchema = headerSchema.extend({
  changes: projectChangesSchema,
  tail: z.object({ id: issueId, from: revision, keepImages: z.boolean() }).strict().optional(),
});
export type ProjectPatch = z.infer<typeof projectPatchSchema>;
export type ProjectSync = z.infer<typeof projectSyncSchema>;
export type ProjectChanges = ProjectSync["changes"];

export function blankProject({ machineId, cwd }: ProjectTarget): Project {
  return { machineId, cwd, revision: 0, status: "Planned", progress: 0, documents: [] };
}

export function issueSummary(issue: ProjectIssue): ProjectIssue {
  const { images, activity, ...fields } = issue;
  // List ordering only needs the completion change (or first change) and last event.
  const change = activity.findLast(entry => entry.kind === "change" && /\bstatus\b.*\bto Done\b/.test(entry.text))
    ?? activity.find(entry => entry.kind === "change");
  const last = activity.at(-1);
  return { ...fields, activity: last ? change && change !== last ? [change, last] : [last] : [] };
}

function changed<T extends { id: string | number }>(before: T[], after: T[], equal: (a: T, b: T) => boolean) {
  const index = new Map(before.map(item => [item.id, item]));
  const rows = after.filter(item => {
    const old = index.get(item.id);
    return !old || old !== item && !equal(old, item);
  });
  const reordered = before.length !== after.length || after.some((item, i) => item.id !== before[i]?.id);
  return { rows: rows.length ? rows : undefined, order: reordered ? after.map(item => item.id) as T["id"][] : undefined };
}

function same(a: unknown, b: unknown) { return a === b || JSON.stringify(a) === JSON.stringify(b); }
function sameImages(a: ProjectIssue["images"], b: ProjectIssue["images"]) {
  return a === b || !!a && !!b && a.length === b.length && a.every((item, i) =>
    item.data === b[i]?.data && item.name === b[i]?.name && item.mimeType === b[i]?.mimeType);
}

export function projectPatch(before: Project, next: Project): ProjectPatch {
  if (before.revision !== next.revision || before.machineId !== next.machineId || before.cwd !== next.cwd)
    throw new Error("Project edit does not match the base revision.");
  const docs = changed(before.documents, next.documents, (a, b) => a.title === b.title && a.markdown === b.markdown);
  const milestones = changed(before.plan?.milestones ?? [], next.plan?.milestones ?? [], same);
  const updates = changed(before.plan?.updates ?? [], next.plan?.updates ?? [], same);
  const append: NonNullable<ProjectPatch["patch"]["append"]> = [];
  const clearImages: number[] = [];
  const previous = new Map(before.plan?.issues.map(row => [row.id, row]));
  const issues = changed(before.plan?.issues ?? [], next.plan?.issues ?? [], (a, b) => {
    if (a.activity.length > b.activity.length || a.activity !== b.activity && a.activity.some((entry, i) => !same(entry, b.activity[i])))
      throw new Error("Issue activity can only be appended.");
    if (a.activity.length < b.activity.length) append.push({ id: b.id, entries: b.activity.slice(a.activity.length) });
    return sameImages(a.images, b.images) && same({ ...a, images: undefined, activity: undefined }, { ...b, images: undefined, activity: undefined });
  });
  const rows = issues.rows?.map(item => {
    const old = previous.get(item.id);
    if (!old) return item;
    if (old.images && !item.images) clearImages.push(item.id);
    return { ...item, activity: [], images: sameImages(old.images, item.images) ? undefined : item.images };
  });
  return { ...projectHeader(next), patch: {
    documents: docs.rows, documentOrder: docs.order, milestones: milestones.rows, milestoneOrder: milestones.order,
    issues: rows, issueOrder: issues.order, updates: updates.rows, updateOrder: updates.order,
    resources: same(before.plan?.resources ?? [], next.plan?.resources ?? []) ? undefined : next.plan?.resources,
    append: append.length ? append : undefined, clearImages: clearImages.length ? clearImages : undefined,
  } };
}

function merge<T extends { id: number | string }>(previous: T[], rows?: T[], order?: T["id"][]): T[] {
  if (!rows && !order) return previous;
  const index = new Map(previous.map(item => [item.id, item]));
  for (const row of rows ?? []) index.set(row.id, row);
  if (!order) return [...index.values()];
  return order.map(id => {
    const row = index.get(id);
    if (!row) throw new Error("Missing project row.");
    return row;
  });
}

export function mergeProject(base: Project, { changes, tail, ...header }: ProjectSync): Project {
  const before = base.plan;
  if (tail) {
    const previous = before?.issues.find(item => item.id === tail.id);
    const issue = changes.issues?.find(item => item.id === tail.id);
    if (!issue || !previous || tail.from !== base.revision) throw new Error("Missing issue detail for incremental refresh.");
    issue.activity = previous.activity.concat(issue.activity);
    if (tail.keepImages) issue.images = previous.images;
  }
  const plan: ProjectPlan | undefined = header.plan && {
    ...header.plan,
    issues: merge(before?.issues ?? [], changes.issues, changes.issueOrder),
    milestones: merge(before?.milestones ?? [], changes.milestones, changes.milestoneOrder),
    updates: merge(before?.updates ?? [], changes.updates, changes.updateOrder),
    resources: changes.resources ?? before?.resources ?? [],
  };
  const result: Project = { ...header, plan, documents: merge(base.documents, changes.documents, changes.documentOrder) };
  if (!plan) delete result.plan;
  return result;
}
