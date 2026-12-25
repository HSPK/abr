import { createSignal, onCleanup } from "solid-js";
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

const activityOrderKey = "erga.issue-activity.newest-first.v1";
const [newestFirst, setNewestFirst] = createSignal(false);
const [orderUnsaved, setOrderUnsaved] = createSignal(false);

export function issueActivityOrder() {
  function restore() {
    try {
      setNewestFirst(localStorage.getItem(activityOrderKey) === "true");
      setOrderUnsaved(false);
    } catch { /* Keep the tab's current order when storage is unavailable. */ }
  }
  if (!orderUnsaved()) restore();
  function sync(event: StorageEvent) {
    if (event.key === activityOrderKey || event.key === null) restore();
  }
  window.addEventListener("storage", sync);
  onCleanup(() => window.removeEventListener("storage", sync));

  function toggle() {
    const next = setNewestFirst(value => !value);
    try {
      localStorage.setItem(activityOrderKey, String(next));
      setOrderUnsaved(false);
    } catch { setOrderUnsaved(true); }
  }
  return { newestFirst, toggle, orderUnsaved };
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

// Only the complete hierarchy is reusable. Filtering can promote a child to a root.
type IssueOrder = Pick<IssueDisplay, "ordering" | "reverseOrder" | "recent"> & {
  items: ProjectIssue[];
  hierarchy: ReturnType<typeof buildHierarchy>;
};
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
  const { byId, children: branches, orderedById } = issueIndex(issues);
  const milestone = (issue: ProjectIssue) => effectiveMilestone(issue, byId);
  const { ordering, reverseOrder, recent, children, completed } = display;
  const { status, priority, label } = filters;
  const cached = orders.get(issues);
  const ordered = cached && cached.ordering === ordering && cached.reverseOrder === reverseOrder && cached.recent === recent;
  const all = (children || !branches.size) && !milestoneId && !status && !priority && !label && completed === "All";
  if (all && ordered) return { byId, ...cached.hierarchy, milestone, milestoneId, filters };
  const needsSort = !ordered && !(orderedById && ordering === "Issue ID" && !reverseOrder && !recent);
  const visible = all ? (needsSort ? issues.slice() : issues) : [];
  if (!all) {
    const days = completed === "Past week" ? 7 : completed === "Past month" ? 30 : 0;
    const cutoff = days ? Date.now() - days * 86400000 : 0;
    for (const issue of ordered ? cached.items : issues) {
      if (!children && issue.parentId || status && status !== issue.status || priority && priority !== issue.priority ||
          milestoneId && milestone(issue) !== milestoneId || label && !issue.labels.includes(label)) continue;
      if (issue.status === "Done" && (completed === "Hide" || days && completedAt(issue) < cutoff)) continue;
      visible.push(issue);
    }
    // Filters (including rolling cutoffs) can leave the complete ordering intact.
    if (ordered && visible.length === issues.length) return { byId, ...cached.hierarchy, milestone, milestoneId, filters };
  }
  if (needsSort) sortIssues(visible, display);
  const hierarchy = buildHierarchy(visible, byId);
  if (visible.length === issues.length) {
    orders.set(issues, { ordering, reverseOrder, recent, items: visible, hierarchy });
  }
  return { byId, ...hierarchy, milestone, milestoneId, filters };
}

function buildHierarchy(visible: ProjectIssue[], byId: Map<number, ProjectIssue>) {
  const matching = new Set<number>();
  const children = new Map<number, number[]>();
  const roots: number[] = [];
  // A child can sort before its parent. Only filtered views need a separate membership pass.
  const complete = visible.length === byId.size;
  const parents = complete ? byId : matching;
  if (!complete) for (const issue of visible) matching.add(issue.id);
  for (const { id, parentId } of visible) {
    if (complete) matching.add(id);
    if (!parentId || !parents.has(parentId)) { roots.push(id); continue; }
    const nested = children.get(parentId);
    if (nested) nested.push(id);
    else children.set(parentId, [id]);
  }
  return { children, roots, matching };
}

type Bucket = { label: string; initial: Partial<ProjectIssue> };
const statusBuckets = new Map<string, Bucket>(issueStatuses.map(status => [status, { label: status, initial: { status } }]));
const priorityBuckets = new Map<string, Bucket>(priorities.map(priority => [priority,
  { label: priority === "None" ? "No priority" : priority, initial: { priority } }]));
const ungrouped = new Map<string, Bucket>([["", { label: "All issues", initial: {} }]]);

function buckets(field: IssueDisplay["grouping"], milestones: ProjectMilestone[]): ReadonlyMap<string, Bucket> {
  switch (field) {
    case "Status": return statusBuckets;
    case "Priority": return priorityBuckets;
    case "Milestone": {
      const result = new Map<string, Bucket>(milestones.map(({ id, title }) => [id, { label: title, initial: { milestoneId: id } }]));
      result.set("", { label: "No milestone", initial: { milestoneId: undefined } });
      return result;
    }
    case "No grouping": return ungrouped;
  }
}

export function issueSections(tree: ReturnType<typeof issueHierarchy>, milestones: ProjectMilestone[], display: IssueDisplay) {
  const group = (field: IssueDisplay["grouping"], item: ProjectIssue) => {
    if (field === "Status") return item.status;
    if (field === "Priority") return item.priority;
    if (field === "Milestone") return tree.milestone(item) ?? "";
    return "";
  };
  const primary = buckets(display.grouping, milestones);
  const filter = display.grouping === "Status" ? tree.filters.status : display.grouping === "Priority" ? tree.filters.priority :
    display.grouping === "Milestone" ? tree.milestoneId : undefined;
  const hideDone = display.grouping === "Status" && display.completed === "Hide";
  const secondary = buckets(display.subgroup, milestones);
  const sections = new Map<string, Bucket & { count: number; hasChildren: boolean; rows: Map<string, number[]> }>();
  for (const [key, bucket] of display.reverseGroups ? [...primary].reverse() : primary) {
    if (filter && key !== filter || hideDone && key === "Done") continue;
    sections.set(key, { ...bucket, count: 0, hasChildren: false, rows: new Map() });
  }
  // A matching filter or “No grouping” can leave one flat section already in display order.
  if (sections.size === 1 && display.subgroup === "No grouping" && !tree.children.size) {
    const section = sections.values().next().value!;
    section.count = tree.roots.length;
    if (section.count) section.rows.set("", tree.roots);
    return { sections, secondary };
  }
  const nested = !display.board && tree.children.size ? tree.children : undefined;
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
    if (nested?.has(id)) section.hasChildren = true;
  }
  return { sections, secondary };
}
