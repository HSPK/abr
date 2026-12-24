import { effectiveMilestone, type ProjectIssue, type ProjectPlan } from "../../../../src/protocol/projects.ts";
export { recordActivity, removeIssue } from "../../../../src/protocol/projects.ts";

export function singleLineIssueText(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ");
}

const emptyProgress = { total: 0, done: 0, started: 0, percent: 0 };

export function countSubIssue(progress: { total: number; done: number }, issue: Pick<ProjectIssue, "status">) {
  if (issue.status !== "Canceled") progress.total++;
  if (issue.status === "Done") progress.done++;
}

// Overview, Insights and the issue list share an immutable issue snapshot.
type IssueIndex = {
  byId: Map<number, ProjectIssue>;
  children: Map<number, number[]>;
  orderedById: boolean;
  progress?: ReturnType<typeof indexProgress>;
};
const indexes = new WeakMap<ProjectIssue[], IssueIndex>();

export function issueIndex(issues: ProjectIssue[]): IssueIndex {
  const cached = indexes.get(issues);
  if (cached) return cached;
  const byId = new Map<number, ProjectIssue>();
  const children = new Map<number, number[]>();
  let orderedById = true;
  let previousId = 0;
  for (const issue of issues) {
    const { id, parentId } = issue;
    if (id < previousId) orderedById = false;
    previousId = id;
    byId.set(id, issue);
    // Even canceled children make their parent a non-leaf, as in issueScope.
    if (parentId !== undefined) {
      const siblings = children.get(parentId);
      if (siblings) siblings.push(id);
      else children.set(parentId, [id]);
    }
  }
  const index = { byId, children, orderedById };
  indexes.set(issues, index);
  return index;
}

export function issueSubtree(issues: ProjectIssue[], id: number) {
  const { children } = issueIndex(issues);
  const result = new Set([id]);
  for (const parent of result) {
    for (const child of children.get(parent) ?? []) result.add(child);
  }
  return result;
}

function indexProgress({ byId, children }: IssueIndex) {
  const progress = new Map<string | undefined, typeof emptyProgress>();
  const overall = { ...emptyProgress };
  function count(stats: typeof emptyProgress, status: ProjectIssue["status"]) {
    stats.total++;
    if (status === "Done") stats.done++;
    else if (status === "In progress" || status === "In review") stats.started++;
  }
  for (const issue of byId.values()) {
    if (children.has(issue.id)) continue;
    const status = issue.status;
    if (status === "Canceled") continue;
    count(overall, status);
    const id = effectiveMilestone(issue, byId);
    if (!id) continue;
    let stats = progress.get(id);
    if (!stats) {
      stats = { ...emptyProgress };
      progress.set(id, stats);
    }
    count(stats, status);
  }
  if (overall.total) progress.set(undefined, overall);
  for (const stats of progress.values()) stats.percent = Math.round(stats.done / stats.total * 100);
  return progress;
}

export function issueProgress(plan: ProjectPlan, milestoneId?: string): Readonly<typeof emptyProgress> {
  const index = issueIndex(plan.issues);
  const progress = index.progress ??= indexProgress(index);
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
