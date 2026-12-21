import type { ProjectIssue, ProjectPlan } from "../../../../src/protocol/projects.ts";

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
    if (milestoneId && (issue.milestoneId ?? parent?.milestoneId) !== milestoneId) continue;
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
