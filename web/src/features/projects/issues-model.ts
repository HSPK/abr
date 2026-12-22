import { effectiveMilestone, type ProjectIssue, type ProjectPlan } from "../../../../src/protocol/projects.ts";
export { recordActivity, removeIssue } from "../../../../src/protocol/projects.ts";

const emptyProgress = { total: 0, done: 0, started: 0, percent: 0 };

// Overview, Insights and the issue list share an immutable issue snapshot.
type IssueIndex = {
  byId: Map<number, ProjectIssue>;
  hasChildren: Set<number>;
  progress?: ReturnType<typeof indexProgress>;
};
const indexes = new WeakMap<ProjectIssue[], IssueIndex>();

export function issueIndex(issues: ProjectIssue[]): IssueIndex {
  const cached = indexes.get(issues);
  if (cached) return cached;
  const byId = new Map<number, ProjectIssue>();
  const hasChildren = new Set<number>();
  for (const issue of issues) {
    byId.set(issue.id, issue);
    // Even canceled children make their parent a non-leaf, as in issueScope.
    if (issue.parentId !== undefined) hasChildren.add(issue.parentId);
  }
  const index = { byId, hasChildren };
  indexes.set(issues, index);
  return index;
}

function indexProgress(byId: Map<number, ProjectIssue>, hasChildren: Set<number>) {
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
  for (const issue of byId.values()) {
    if (hasChildren.has(issue.id) || issue.status === "Canceled") continue;
    count(undefined, issue);
    const parent = issue.parentId ? byId.get(issue.parentId) : undefined;
    const id = effectiveMilestone(issue, parent);
    if (id) count(id, issue);
  }
  for (const stats of progress.values()) stats.percent = Math.round(stats.done / stats.total * 100);
  return progress;
}

export function issueProgress(plan: ProjectPlan, milestoneId?: string): Readonly<typeof emptyProgress> {
  const index = issueIndex(plan.issues);
  const progress = index.progress ??= indexProgress(index.byId, index.hasChildren);
  return progress.get(milestoneId) ?? emptyProgress;
}

export function updateIssue(plan: ProjectPlan, issue: ProjectIssue): ProjectPlan {
  return { ...plan, issues: plan.issues.map(item => item.id === issue.id ? issue : item) };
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
