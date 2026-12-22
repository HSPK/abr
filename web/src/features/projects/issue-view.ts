import { createSignal } from "solid-js";
import { z } from "zod";
import { effectiveMilestone, issuePriorities, issueStatuses, type ProjectIssue, type ProjectMilestone } from "../../../../src/protocol/projects.ts";
import { shortId } from "../../shared/short-id.ts";
import { issueIndex } from "./issues-model.ts";

export const groupings = ["Status", "Priority", "Milestone", "No grouping"] as const;
export const orderings = ["Issue ID", "Priority", "Due date", "Title"] as const;
export const completedOptions = ["All", "Past week", "Past month", "Hide"] as const;
const displaySchema = z.object({
  board: z.boolean(), grouping: z.enum(groupings), subgroup: z.enum(groupings), ordering: z.enum(orderings),
  reverseGroups: z.boolean(), reverseOrder: z.boolean(), recent: z.boolean(), completed: z.enum(completedOptions),
  children: z.boolean(),
});
export type IssueDisplay = z.infer<typeof displaySchema>;
export type IssueFilters = { status?: string; priority?: string; label?: string };
const defaults: IssueDisplay = {
  board: false, grouping: "Status", subgroup: "No grouping", ordering: "Issue ID",
  reverseGroups: false, reverseOrder: false, recent: false, completed: "All", children: true,
};

export function issuePreferences(projectId: string) {
  const key = `abr.issue-view.${shortId(projectId)}`;
  function read() {
    try { return displaySchema.safeParse(JSON.parse(localStorage.getItem(key) ?? "null")).data ?? defaults; }
    catch { return defaults; }
  }
  const [display, setDisplay] = createSignal(read());
  function change(patch: Partial<IssueDisplay>) {
    const next = { ...display(), ...patch };
    if (next.grouping === "No grouping" || next.grouping === next.subgroup) next.subgroup = "No grouping";
    setDisplay(next);
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { /* Storage can be disabled; keep the in-memory view. */ }
  }
  return { display, change };
}

// Comments and subsequent property edits must not make a completed issue look newly finished.
const completionTimes = new WeakMap<ProjectIssue, number>();
function completedAt(issue: ProjectIssue) {
  const cached = completionTimes.get(issue);
  if (cached !== undefined) return cached;
  const change = issue.activity.findLast(entry => entry.kind === "change" && /\bstatus\b.*\bto Done\b/.test(entry.text))
    ?? issue.activity.find(entry => entry.kind === "change");
  const at = change ? Date.parse(change.at) : 0;
  completionTimes.set(issue, at);
  return at;
}

const priorities = [...issuePriorities.slice(1), "None"] as const;
const rank = (item: ProjectIssue) => priorities.indexOf(item.priority);

// Keep one full ordering per immutable snapshot. Filters and rolling cutoffs always run afresh.
type IssueOrder = Pick<IssueDisplay, "ordering" | "reverseOrder" | "recent"> & { items: ProjectIssue[] };
const orders = new WeakMap<ProjectIssue[], IssueOrder>();

function sortIssues(visible: ProjectIssue[], { ordering, reverseOrder, recent }: IssueDisplay) {
  const direction = reverseOrder ? -1 : 1;
  visible.sort((a, b) => {
    if (recent && (a.status === "Done" || b.status === "Done")) {
      if (a.status !== b.status) return a.status === "Done" ? 1 : -1;
      const difference = completedAt(b) - completedAt(a);
      if (difference) return difference;
    }
    if (ordering === "Priority") return direction * (rank(a) - rank(b));
    if (ordering === "Title") return direction * a.title.localeCompare(b.title);
    if (ordering === "Due date") {
      if (!a.dueDate || !b.dueDate) return Number(!!b.dueDate) - Number(!!a.dueDate);
      return direction * a.dueDate.localeCompare(b.dueDate);
    }
    return direction * (a.id - b.id);
  });
}

export function issueHierarchy(issues: ProjectIssue[], milestoneId: string | undefined, filters: IssueFilters, display: IssueDisplay) {
  const { byId, hasChildren } = issueIndex(issues);
  const milestone = (issue: ProjectIssue) => effectiveMilestone(issue, issue.parentId ? byId.get(issue.parentId) : undefined);
  const days = display.completed === "Past week" ? 7 : display.completed === "Past month" ? 30 : 0;
  const cutoff = Date.now() - days * 86400000;
  const { ordering, reverseOrder, recent } = display;
  const cached = orders.get(issues);
  const ordered = cached && cached.ordering === ordering && cached.reverseOrder === reverseOrder && cached.recent === recent;
  const visible = (ordered ? cached.items : issues).filter(issue => {
    if (!display.children && issue.parentId || milestoneId && milestone(issue) !== milestoneId ||
        filters.status && filters.status !== issue.status || filters.priority && filters.priority !== issue.priority ||
        filters.label && !issue.labels.includes(filters.label)) return false;
    if (issue.status !== "Done") return true;
    if (display.completed === "Hide") return false;
    if (days && completedAt(issue) < cutoff) return false;
    return true;
  });
  if (!ordered) {
    sortIssues(visible, display);
    if (visible.length === issues.length) orders.set(issues, { ordering, reverseOrder, recent, items: visible });
  }
  const matching = new Set<number>();
  const children = new Map<number, number[]>();
  const roots: number[] = [];
  const flat = !display.children || !hasChildren.size;
  for (const issue of visible) {
    matching.add(issue.id);
    if (flat) roots.push(issue.id);
  }
  if (flat) return { byId, children, roots, matching, milestone, milestoneId, filters };
  for (const { id, parentId } of visible) {
    if (!parentId || !matching.has(parentId)) { roots.push(id); continue; }
    const nested = children.get(parentId);
    if (nested) nested.push(id);
    else children.set(parentId, [id]);
  }
  return { byId, children, roots, matching, milestone, milestoneId, filters };
}

type Bucket = { label: string; initial: Partial<ProjectIssue> };
function buckets(field: IssueDisplay["grouping"], milestones: ProjectMilestone[]): Map<string, Bucket> {
  switch (field) {
    case "Status": return new Map(issueStatuses.map(status => [status, { label: status, initial: { status } }]));
    case "Priority": return new Map(priorities.map(priority => [priority,
      { label: priority === "None" ? "No priority" : priority, initial: { priority } }]));
    case "Milestone": {
      const result = new Map<string, Bucket>(milestones.map(({ id, title }) => [id, { label: title, initial: { milestoneId: id } }]));
      result.set("", { label: "No milestone", initial: { milestoneId: undefined } });
      return result;
    }
    case "No grouping": return new Map([["", { label: "All issues", initial: {} }]]);
  }
}

export function issueSections(tree: ReturnType<typeof issueHierarchy>, milestones: ProjectMilestone[], display: IssueDisplay,
  collapsed: Set<number>) {
  const group = (field: IssueDisplay["grouping"], item: ProjectIssue) => {
    if (field === "Status") return item.status;
    if (field === "Priority") return item.priority;
    if (field === "Milestone") return tree.milestone(item) ?? "";
    return "";
  };
  const primary = [...buckets(display.grouping, milestones)].filter(([key]) => {
    if (display.grouping === "Status") return (!tree.filters.status || key === tree.filters.status) &&
      (display.completed !== "Hide" || key !== "Done");
    if (display.grouping === "Priority") return !tree.filters.priority || key === tree.filters.priority;
    if (display.grouping === "Milestone") return !tree.milestoneId || key === tree.milestoneId;
    return true;
  });
  if (display.reverseGroups) primary.reverse();
  const secondary = buckets(display.subgroup, milestones);
  const sections = new Map(primary.map(([key, bucket]) => [key, {
    ...bucket, count: 0, hasChildren: false, rows: new Map<string, number[]>(),
  }]));
  for (const id of display.board ? tree.matching : tree.roots) {
    const item = tree.byId.get(id)!;
    const section = sections.get(group(display.grouping, item))!;
    const sub = group(display.subgroup, item);
    let ids = section.rows.get(sub);
    if (!ids) {
      ids = [];
      section.rows.set(sub, ids);
    }
    section.count++;
    ids.push(id);
    const children = !display.board && tree.children.get(id);
    if (children) {
      section.hasChildren = true;
      if (!collapsed.has(id)) ids.push(...children);
    }
  }
  return { sections, secondary };
}
