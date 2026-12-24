import { z } from "zod";
import {
  effectiveMilestone, emptyProjectPlan, issueKey, issueLead, issueScope, milestoneProgress,
  projectDocumentSchema, projectIssueSchema, projectPlanSchema, projectSchema, projectTargetSchema,
  type Project, type ProjectIssue,
} from "./projects.js";

const documentHeader = projectDocumentSchema.omit({ markdown: true });
const progress = z.object({ done: z.number().int(), total: z.number().int(), percent: z.number().int() });
const { summary, description, status, priority, progress: storedProgress } = projectSchema.shape;
const overviewSchema = z.object({
  summary, description, status, priority, progress: storedProgress,
  health: projectPlanSchema.shape.health, targetDate: projectPlanSchema.shape.targetDate,
  resources: projectPlanSchema.shape.resources, documents: z.array(documentHeader),
  issues: z.number().int(), milestones: z.number().int(), issueProgress: progress,
  currentMilestone: projectPlanSchema.shape.milestones.element.extend({ progress }).optional(),
  recentUpdates: z.array(projectPlanSchema.shape.updates.element.extend({ truncated: z.boolean() })).max(3),
});
export const issueDetail = projectIssueSchema.omit({ images: true }).extend({
  key: z.string(), effectiveMilestoneId: z.uuid().optional(), imageCount: z.number().int(),
  collaboratorSessionIds: projectIssueSchema.shape.sessionIds.optional(),
}).transform(item => ({ ...item, ...issueAgents(item) }));
export const projectReadSchema = projectTargetSchema.extend({
  query: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("overview") }).strict(),
    z.object({ kind: z.literal("issue"), issue: z.string().min(1).max(32) }).strict(),
    z.object({ kind: z.literal("documents"), search: z.string().trim().min(1).max(256).optional() }).strict(),
    z.object({ kind: z.literal("document"), id: projectDocumentSchema.shape.id }).strict(),
  ]),
});
export const projectReadReplySchema = projectTargetSchema.extend({
  revision: projectSchema.shape.revision,
  result: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("overview"), project: overviewSchema, latestUpdate: projectPlanSchema.shape.updates.element.optional() }),
    z.object({ kind: z.literal("issue"), project: overviewSchema, issue: issueDetail }),
    z.object({ kind: z.literal("documents"), documents: z.array(documentHeader.extend({ excerpt: z.string().max(240).optional() })) }),
    z.object({ kind: z.literal("document"), document: projectDocumentSchema }),
  ]),
});
export type ProjectRead = z.infer<typeof projectReadSchema>;
export type ProjectReadReply = z.infer<typeof projectReadReplySchema>;

function issueAgents(item: ProjectIssue) {
  const leadSessionId = issueLead(item);
  return { leadSessionId, collaboratorSessionIds: item.sessionIds.filter(id => id !== leadSessionId) };
}

export function issueInfo(project: Project, item: ProjectIssue) {
  const { images, ...fields } = item;
  const byId = item.parentId ? new Map(project.plan?.issues.map(issue => [issue.id, issue])) : undefined;
  return { ...fields, ...issueAgents(item), key: issueKey(project, item.id), effectiveMilestoneId: effectiveMilestone(item, byId),
    imageCount: images?.length ?? 0 };
}

export function projectOverview(project: Project, milestoneId?: string) {
  const { plan = emptyProjectPlan(), documents, summary, description, status, priority, progress } = project;
  const stages = plan.milestones;
  const scope = issueScope(plan);
  const parents = new Map(plan.issues.map(item => [item.id, item]));
  const active = new Set<string>(), pending = new Set<string>(), assigned = new Set<string>();
  for (const item of scope) {
    const id = effectiveMilestone(item, parents);
    if (!id) continue;
    assigned.add(id);
    if (item.status === "Done") continue;
    pending.add(id);
    if (item.status === "In progress" || item.status === "In review") active.add(id);
  }
  const current = stages.find(row => row.id === milestoneId) ?? stages.find(row => active.has(row.id)) ??
    stages.find(row => pending.has(row.id)) ?? stages.find(row => !assigned.has(row.id));
  const updates = [...plan.updates].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return {
    latestUpdate: updates[0],
    project: {
      summary, description, status, priority, progress, health: plan.health, targetDate: plan.targetDate,
      issueProgress: milestoneProgress(plan), issues: plan.issues.length, milestones: stages.length,
      currentMilestone: current && { ...current, progress: milestoneProgress(plan, current.id) },
      recentUpdates: updates.slice(0, 3).map(row => ({ ...row, text: row.text.slice(0, 768), truncated: row.text.length > 768 })),
      documents: documents.map(({ id, title }) => ({ id, title })), resources: plan.resources,
    },
  };
}

export function readProject(project: Project, query: ProjectRead["query"],
  readMarkdown = (doc: Project["documents"][number]) => doc.markdown): ProjectReadReply | undefined {
  const { machineId, cwd, revision } = project;
  const target = { machineId, cwd, revision };
  const { kind } = query;
  switch (kind) {
    case "overview":
      return { ...target, result: { kind, ...projectOverview(project) } };
    case "issue": {
      const item = project.plan?.issues.find(row => String(row.id) === query.issue || issueKey(project, row.id) === query.issue);
      if (!item) return;
      const issue = issueInfo(project, item);
      return { ...target, result: { kind, issue, project: projectOverview(project, issue.effectiveMilestoneId).project } };
    }
    case "document": {
      const document = project.documents.find(row => row.id === query.id);
      return document && { ...target, result: { kind, document } };
    }
    case "documents": {
      const search = query.search?.toLowerCase();
      const documents = project.documents.flatMap(doc => {
        const { id, title } = doc;
        if (!search) return [{ id, title }];
        const markdown = readMarkdown(doc);
        const match = markdown.toLowerCase().indexOf(search);
        if (match < 0 && !title.toLowerCase().includes(search)) return [];
        const start = Math.max(0, match - 72);
        return [{ id, title, excerpt: markdown.slice(start, start + 240) }];
      });
      return { ...target, result: { kind, documents } };
    }
  }
}
