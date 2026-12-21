import { issueScope, type ProjectIssue, type ProjectPlan } from "../../../../src/protocol/projects.ts";

const emptyProgress = { total: 0, done: 0, started: 0, percent: 0 };

function effectiveMilestone(issue: ProjectIssue, parent?: ProjectIssue) {
  return issue.milestoneId ?? parent?.milestoneId;
}

function indexProgress(plan: ProjectPlan) {
  const byId = new Map(plan.issues.map(issue => [issue.id, issue]));
  const progress = new Map<string | undefined, typeof emptyProgress>();
  function count(id: string | undefined, issue: ProjectIssue) {
    let stats = progress.get(id);
    if (!stats) {
      stats = { ...emptyProgress };
      progress.set(id, stats);
    }
    stats.total++;
    if (issue.status === "Done") stats.done++;
    if (issue.status === "In progress" || issue.status === "In review") stats.started++;
  }
  for (const issue of issueScope(plan)) {
    count(undefined, issue);
    const parent = issue.parentId ? byId.get(issue.parentId) : undefined;
    const id = effectiveMilestone(issue, parent);
    if (id) count(id, issue);
  }
  for (const stats of progress.values()) stats.percent = Math.round(stats.done / stats.total * 100);
  return progress;
}

// Overview and Insights can both stay mounted with the same immutable issue snapshot.
const progressByIssues = new WeakMap<ProjectIssue[], ReturnType<typeof indexProgress>>();

export function issueProgress(plan: ProjectPlan, milestoneId?: string): Readonly<typeof emptyProgress> {
  let progress = progressByIssues.get(plan.issues);
  if (!progress) {
    progress = indexProgress(plan);
    progressByIssues.set(plan.issues, progress);
  }
  return progress.get(milestoneId) ?? emptyProgress;
}

export function recordActivity(issue: ProjectIssue, text: string, kind: "comment" | "change" = "change"): ProjectIssue {
  const activity = [...issue.activity, { at: new Date().toISOString(), kind, text }];
  if (activity.length > 100) {
    const firstChange = activity.findIndex(entry => entry.kind === "change");
    if (firstChange < 0) return issue;
    activity.splice(firstChange, 1);
  }
  return { ...issue, activity };
}

export function updateIssue(plan: ProjectPlan, issue: ProjectIssue): ProjectPlan {
  return { ...plan, issues: plan.issues.map(item => item.id === issue.id ? issue : item) };
}

export function removeIssue(plan: ProjectPlan, id: number, key: string): ProjectPlan {
  const removed = plan.issues.find(item => item.id === id);
  const issues = plan.issues.filter(item => item.id !== id).map(item => {
    const relations = item.relations.filter(link => link.issueId !== id);
    if (item.parentId !== id && relations.length === item.relations.length) return item;
    return recordActivity({
      ...item, relations,
      ...(item.parentId === id && { parentId: undefined, milestoneId: item.milestoneId ?? removed?.milestoneId }),
    }, `${key} was deleted`);
  });
  return { ...plan, issues };
}

// An issue cannot be blocked by anything that already depends on it, even indirectly.
export function dependents(issues: ProjectIssue[], id: number) {
  const reverse = new Map<number, number[]>();
  for (const issue of issues) {
    for (const link of issue.relations) {
      if (link.type === "Blocked by") {
        const list = reverse.get(link.issueId) ?? [];
        list.push(issue.id);
        reverse.set(link.issueId, list);
      }
    }
  }
  const result = new Set([id]);
  for (const target of result) {
    for (const dependent of reverse.get(target) ?? []) result.add(dependent);
  }
  return result;
}

export function issueHierarchy(issues: ProjectIssue[], milestoneId?: string) {
  const byId = new Map(issues.map(issue => [issue.id, issue]));
  const children = new Map<number, number[]>();
  const matching = new Set<number>();
  for (const issue of issues) {
    const parent = issue.parentId ? byId.get(issue.parentId) : undefined;
    if (milestoneId && effectiveMilestone(issue, parent) !== milestoneId) continue;
    matching.add(issue.id);
    if (parent) {
      const ids = children.get(parent.id) ?? [];
      ids.push(issue.id);
      children.set(parent.id, ids);
    }
  }
  const roots = issues.filter(issue => !issue.parentId && (matching.has(issue.id) || children.has(issue.id)));
  return { byId, children, roots: roots.map(item => item.id), matching };
}
