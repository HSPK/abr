import { For, Show, batch, createEffect, createMemo, createSelector, createSignal, mapArray, on, onCleanup, untrack, type JSX } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { issueKey, issueLead, issuePriorities, type Project, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { view, setView } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { ActiveFilterChips, RemovableChip } from "../../components/chips.tsx";
import { Button, EmptyState, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { createInventoryFold, InventoryRow, inventoryScrollEdges, toggleInventorySection } from "../../components/inventory.tsx";
import { SessionIndicator } from "../../components/session-indicator.tsx";
import { groupSessionProjects } from "../../domain/project-groups.ts";
import { sessionIndicator } from "../../domain/model.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { ProjectLeading } from "../projects/identity.tsx";
import { QuickIssueStatus } from "../projects/issues-fields.tsx";
import { countSubIssue, issueIndex, recordActivity, updateIssue } from "../projects/issues-model.ts";
import { pendingIssueSessions } from "./conversation-drafts.ts";
import "./issue-inventory.css";

type IssueRow = Pick<ProjectIssue, "id" | "parentId" | "title" | "priority" | "labels" | "status"> & {
  key: string; assigned: string | undefined;
};
export type IssueMatch = Pick<IssueRow, "key" | "title" | "status"> & { project: string; issue: number; detail: string };
const priorityOrder = [...issuePriorities.slice(1), "None"] as const;
const pageSize = 24;

function matchesStatus(row: IssueRow, status: typeof view.issueSidebar.status) {
  return status === "Open" ? row.status !== "Done" && row.status !== "Canceled" : status === "All" || row.status === status;
}

function matchesSearch(row: IssueRow, name: string, search: string) {
  return !search || `${name} ${row.key} ${row.title}`.toLowerCase().includes(search);
}

export function issueScopes() {
  const { status, priority, machine, label } = view.issueSidebar;
  return [
    { name: "status", text: status === "Open" ? "" : status === "All" ? "All statuses" : status, clear: "Open" },
    { name: "priority", text: priority === "All" ? "" : priority === "None" ? "No priority" : priority, clear: "All" },
    { name: "label", text: label, clear: "" },
    { name: "machine", text: machine === "all" ? "" : view.registry.machines.find(m => m.id === machine)?.label ?? machine, clear: "all" },
  ].filter(scope => scope.text);
}

function projectRows(project: Project, previous?: IssueRow[]): IssueRow[] {
  const issues = project.plan?.issues ?? [];
  let byId: Map<number, IssueRow> | undefined;
  const next = issues.map((item, index) => {
    const { id, parentId, title, priority, labels, status } = item;
    let old = previous?.[index];
    if (previous && old?.id !== id) {
      byId ??= new Map(previous.map(row => [row.id, row]));
      old = byId.get(id);
    }
    const assigned = issueLead(item);
    if (old && old.parentId === parentId && old.title === title && old.priority === priority && old.status === status &&
        old.assigned === assigned && sameOrder(old.labels, labels)) return old;
    return { id, key: issueKey(project, id), parentId, title, priority, labels, status, assigned };
  });
  return previous && sameOrder(previous, next) ? previous : next;
}

export function createIssueInventory(actions: () => ApplicationActions) {
  const [visible, setVisible] = createSignal(!document.hidden);
  const visibility = () => setVisible(!document.hidden);
  document.addEventListener("visibilitychange", visibility);
  onCleanup(() => document.removeEventListener("visibilitychange", visibility));
  const [limit, setLimit] = createSignal(pageSize);
  const [rows, setRows] = createSignal(new Map<string, IssueRow[]>());
  const [reveal, setReveal] = createSignal<{ key: string; id: number }>();
  const [writes, setWrites] = createSignal<{
    key: string; id: number; status: ProjectIssue["status"]; write: Promise<void>;
  }[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const refreshed = new Map<string, number>();
  const active = () => view.signedIn && (view.issueSidebar.active || view.searchingIssues);
  const groups = createMemo(() => groupSessionProjects(active() ? view.inventorySessions.filter(s => s.cwd && s.cwd.length <= 4096) : [], view.projectOrder));
  const projects = createMemo(() => [...groups().keys()].filter(key =>
    view.issueSidebar.machine === "all" || groups().get(key)!.machineId === view.issueSidebar.machine), [], { equals: sameOrder });
  const targets = createMemo(() => {
    const keys = projects().slice(0, limit());
    const key = reveal()?.key;
    if (key && !keys.includes(key) && projects().includes(key)) keys.push(key);
    return keys;
  }, [], { equals: sameOrder });
  // Share reads, but never expand the sidebar page or apply its filters to global results.
  const readTargets = createMemo(() => view.searchingIssues ? [...groups().keys()] : targets(), [], { equals: sameOrder });
  function search(query: string) {
    const matches: IssueMatch[] = [];
    const exact: IssueMatch[] = [];
    const keyQuery = /^[a-z0-9]{1,8}-\d+$/.test(query) ? query.toUpperCase() : "";
    const snapshot = rows();
    for (const [project, group] of groups()) {
      const items = snapshot.get(project);
      if (!items) continue;
      for (let i = items.length - 1; i >= 0; i--) {
        const row = items[i]!;
        const results = row.key === keyQuery ? exact : matches;
        if (results.length >= 100 || !matchesSearch(row, group.label, query)) continue;
        const detail = [group.label, group.machine || group.machineId, row.status, group.path].join(" · ");
        results.push({ project, issue: row.id, key: row.key, title: row.title, status: row.status, detail });
        if (!keyQuery && matches.length === 100) return matches;
      }
    }
    return exact.length ? exact.concat(matches).slice(0, 100) : matches;
  }
  function receive(key: string, project: Project) {
    const current = rows();
    const prior = current.get(key);
    const next = projectRows(project, prior);
    if (next !== prior) setRows(new Map(current).set(key, next));
  }
  function created(project: Project, id: number, open: boolean) {
    const key = projectKey(project.machineId, project.cwd);
    batch(() => {
      if (targets().includes(key)) receive(key, project);
      if (!open) return;
      actions().openProject(key, id);
      if (view.page !== "project" || view.projectId !== key || view.projectRoute !== `/i/${id}`) return;
      const settings = view.issueSidebar;
      setView("issueSidebar", "active", true);
      setView("sidebarGroups", "sessions", true);
      if (settings.machine !== "all" && settings.machine !== project.machineId) setView("issueSidebar", "machine", "all");
      if (!rows().has(key)) receive(key, project);
      const group = groups().get(key);
      const byId = new Map(rows().get(key)?.map(row => [row.id, row]));
      const issue = byId.get(id);
      if (!group || !issue) return;
      const parents = new Set<string>();
      for (let parent = issue.parentId; parent; parent = byId.get(parent)?.parentId) parents.add(`${key}:${parent}`);
      if (!matchesSearch(issue, group.label, settings.query.trim().toLowerCase())) setView("issueSidebar", "query", "");
      if (!matchesStatus(issue, settings.status)) setView("issueSidebar", "status", matchesStatus(issue, "Open") ? "Open" : "All");
      if (settings.priority !== "All" && settings.priority !== issue.priority) setView("issueSidebar", "priority", "All");
      if (settings.label && !issue.labels.includes(settings.label)) setView("issueSidebar", "label", "");
      setView("issueSidebar", "collapsed", keys => keys.filter(item => item !== key));
      setView("issueSidebar", "expandedIssues", keys => [...keys.filter(item => !parents.has(item)), ...parents].slice(-1000));
      setReveal({ key, id });
    });
  }
  function rowsFor(key: string) {
    const confirmed = createMemo(() => rows().get(key));
    const editor = createMemo(() => actions().projectRequest.planFor(key));
    const edits = createMemo(() => writes().filter(edit => edit.key === key), [], { equals: sameOrder });
    return createMemo<IssueRow[]>(() => {
      const items = confirmed() ?? [];
      const owner = editor(), issues = owner?.project?.plan?.issues;
      const changes = edits();
      if (!issues && !changes.length) return items;
      // A collapsed sidebar pauses reads. Use the page's confirmed links, never its optimistic assignments.
      const byId = issues && issueIndex(issues).byId;
      const latest = new Map(changes.map(edit => [edit.id, edit.status]));
      return items.map(row => {
        const issue = byId?.get(row.id);
        const status = latest.get(row.id) ?? issue?.status ?? row.status;
        const assigned = issue && !owner?.saving ? issueLead(issue) : row.assigned;
        return status === row.status && assigned === row.assigned ? row : { ...row, status, assigned };
      });
    }, [], { equals: sameOrder });
  }
  async function changeStatus(key: string, row: IssueRow, status: ProjectIssue["status"], note: string) {
    const group = groups().get(key);
    if (!group) return;
    const target = { machineId: group.machineId, cwd: group.path };
    const previous = writes().findLast(edit => edit.key === key);
    if (!previous && actions().projectRequest.planFor(key)) return saveStatus(key, target, row, status, note);
    // Without a mounted editor, serialize revision-bound writes while showing each change immediately.
    const write: Promise<void> = (previous?.write ?? Promise.resolve()).then(async () => {
      if (!writes().includes(edit)) return;
      if (!await saveStatus(key, target, row, status, note)) {
        // Later selections for this issue depend on the rejected status.
        setWrites(list => list.filter(item => item.key !== key || item.id !== row.id));
      }
    });
    const edit = { key, id: row.id, status, write };
    setWrites(list => [...list, edit]);
    try { await edit.write; }
    finally { setWrites(list => list.filter(item => item !== edit)); }
  }
  async function saveStatus(key: string, target: ProjectTarget, row: IssueRow, status: ProjectIssue["status"], note: string) {
    const { projectRequest: client, notify } = actions();
    try {
      const owner = client.planFor(key);
      if (owner?.disabled) {
        notify("Resolve the project changes before updating the issue.");
        return;
      }
      const project = owner?.project ?? client.cached(key) ?? await client(target);
      const plan = project.plan;
      const issue = plan && issueIndex(plan.issues).byId.get(row.id);
      if (!plan || !issue || issue.status !== row.status) throw new RequestFailure("http", 409);
      const next = updateIssue(plan, recordActivity({ ...issue, status }, note));
      let saved: Project;
      if (owner) {
        if (!await owner.save(next)) return;
        saved = owner.project;
      } else saved = await client(project, { ...project, plan: next });
      if (rows().has(key)) receive(key, client.cached(key) ?? saved);
      return true;
    } catch (error) {
      if (!view.signedIn || error instanceof RequestFailure && error.kind === "cancelled") return;
      notify(error instanceof RequestFailure && error.status === 409
        ? "Project changed elsewhere. Check the latest status and try again." : failureMessage(error));
      setView("projectRefresh", n => n + 1);
    }
  }
  createEffect(() => {
    if (!view.signedIn) setWrites([]);
    const target = reveal();
    if (target && (!active() || view.page !== "project" || view.projectId !== target.key ||
        view.projectRoute !== `/i/${target.id}`)) setReveal(undefined);
  });
  createEffect(() => {
    if (!active()) { refreshed.clear(); setRows(new Map()); setLimit(pageSize); setFailed(false); setLoading(false); }
  });
  createEffect(on([readTargets, active, visible, () => view.searchingIssues || view.sidebarExpanded && view.sidebarGroups.sessions, () => view.projectRefresh],
    ([keys, enabled, shown, expanded, revision]) => {
      if (!enabled) return;
      const wanted = new Set(keys);
      for (const key of refreshed.keys()) if (!wanted.has(key)) refreshed.delete(key);
      if (!shown || !expanded) {
        setRows(previous => new Map([...previous].filter(([key]) => wanted.has(key))));
        return;
      }
      const controller = new AbortController();
      const { signal } = controller;
      const client = actions().projectRequest;
      const previous = rows();
      const result = new Map<string, IssueRow[]>();
      const pending: string[] = [];
      for (const key of keys) {
        if (refreshed.get(key) === revision && previous.has(key)) {
          result.set(key, previous.get(key)!);
          continue;
        }
        pending.push(key);
        const cached = client.cached(key);
        if (cached) result.set(key, projectRows(cached, previous.get(key)));
        else if (previous.has(key)) result.set(key, previous.get(key)!);
      }
      if (previous.size !== result.size || keys.some(key => previous.get(key) !== result.get(key))) setRows(new Map(result));
      setLoading(pending.length > 0);
      setFailed(false);
      const activeProject = view.page === "project" ? view.projectId : undefined;
      const activeIndex = activeProject ? pending.indexOf(activeProject) : -1;
      if (activeIndex > 0) pending.unshift(...pending.splice(activeIndex, 1));
      // Limit parallel index reads and retain only sidebar fields.
      let cursor = 0;
      async function read() {
        while (!signal.aborted && cursor < pending.length) {
          const key = pending[cursor++];
          const group = groups().get(key)!;
          try {
            // Let the page register its read for this notification, regardless of effect order.
            let shared: Project | undefined;
            if (key === activeProject) {
              await Promise.resolve();
              if (signal.aborted) return;
              shared = await client.refreshing(key, revision);
              if (signal.aborted) return;
            }
            const project = shared ?? await client({ machineId: group.machineId, cwd: group.path }, undefined, signal);
            if (signal.aborted) return;
            refreshed.set(key, revision);
            receive(key, client.cached(key) ?? project);
          } catch {
            if (!signal.aborted) setFailed(true);
          }
        }
      }
      void Promise.all([read(), read(), read()]).then(() => { if (!signal.aborted) setLoading(false); });
      onCleanup(() => controller.abort());
    }));
  const labels = createMemo(() => {
    const names = new Set<string>();
    for (const key of targets()) for (const item of rows().get(key) ?? []) for (const label of item.labels) names.add(label);
    return [...names].sort();
  });
  return { groups, targets, rowsFor, labels, loading, failed, search, changeStatus, created, reveal,
    more: () => projects().length > limit(), next: () => setLimit(n => n + pageSize) };
}

export function IssueInventory(props: {
  inventory: ReturnType<typeof createIssueInventory>; open(id: string, issue?: number, assigned?: string): void;
}) {
  const inventory = props.inventory;
  const pending = createMemo(pendingIssueSessions);
  const settings = view.issueSidebar;
  const sessions = createMemo(() => new Map(view.inventorySessions.map(row => [row.id, row])));
  const query = createMemo(() => settings.query.trim().toLowerCase());
  const expanded = createMemo(() => new Set(settings.expandedIssues));
  const filtering = () => !!query() || settings.status !== "Open" || settings.priority !== "All" || !!settings.label;
  const projects = createMemo(mapArray(inventory.targets, key => {
    const rows = inventory.rowsFor(key);
    const groupLabel = createMemo(() => inventory.groups().get(key)?.label);
    const tree = createMemo(() => {
      const { status, priority, label, sort } = settings;
      const search = query();
      const name = search ? groupLabel() ?? "" : "";
      const items = rows();
      const byId = new Map<number, IssueRow>();
      const children = new Map<number, { total: number; done: number; matches: IssueRow[] }>();
      const matching = new Set<number>();
      for (const row of items) {
        byId.set(row.id, row);
        const match = matchesStatus(row, status) &&
          (priority === "All" || row.priority === priority) && (!label || row.labels.includes(label)) &&
          matchesSearch(row, name, search);
        if (match) matching.add(row.id);
        if (!row.parentId) continue;
        const branch = children.get(row.parentId) ?? { total: 0, done: 0, matches: [] };
        countSubIssue(branch, row);
        children.set(row.parentId, branch);
      }
      const compare = (a: IssueRow, b: IssueRow) => (sort === "Priority" ? priorityOrder.indexOf(a.priority) - priorityOrder.indexOf(b.priority)
        : sort === "Title" ? a.title.localeCompare(b.title) : 0) || b.id - a.id;
      // Include the whole path to each match without counting ancestors as matches.
      const visible = new Set(matching);
      const roots: IssueRow[] = [];
      for (const id of visible) {
        const row = byId.get(id)!;
        if (row.parentId) {
          visible.add(row.parentId);
          children.get(row.parentId)!.matches.push(row);
        } else roots.push(row);
      }
      roots.sort(compare);
      for (const branch of children.values()) branch.matches.sort(compare);
      return { byId, roots, children, matching };
    });
    return { key, tree };
  }));
  const matches = createMemo(() => projects().filter(project => project.tree().matching.size), [], { equals: sameOrder });
  const scopes = createMemo(issueScopes);
  let viewport!: HTMLDivElement;
  let restore = true;
  createEffect(() => {
    if (!restore || !matches().length || inventory.loading() || !view.sidebarExpanded || !view.sidebarGroups.sessions) return;
    viewport.scrollTop = untrack(() => settings.scroll);
    restore = false;
  });
  createEffect(on(() => [settings.query, settings.priority, settings.status, settings.label, settings.machine, settings.sort],
    () => { viewport.scrollTop = 0; }, { defer: true }));
  let revealed: ReturnType<typeof inventory.reveal>;
  createEffect(() => {
    const target = inventory.reveal();
    if (!target || revealed === target || !view.sidebarExpanded || !view.sidebarGroups.sessions) return;
    restore = false;
    const frame = requestAnimationFrame(() => {
      viewport.querySelector('[data-issue-key][aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
      revealed = target;
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });

  return <>
    <ActiveFilterChips label="Active issue filters" hidden={!scopes().length}>
      <For each={scopes()}>{scope => <RemovableChip variant="filter"
        label={`Clear issue ${scope.name} filter`} returnFocusId="filter-toggle"
        onRemove={() => setView("issueSidebar", { [scope.name]: scope.clear })}><span>{scope.text}</span></RemovableChip>}</For>
    </ActiveFilterChips>
    <div class="registry-scroll" ref={el => {
      viewport = el;
      inventoryScrollEdges(el, offset => setView("issueSidebar", "scroll", offset));
    }}>
      <div id="sidebar-issues" class="session-list" aria-label="Available issues">
        <For each={matches()}>{({ key, tree }) => {
          const group = () => inventory.groups().get(key)!;
          const target = { machineId: group().machineId, cwd: group().path };
          const selected = createSelector(() => view.page === "project" && view.projectId === key ? view.projectRoute : "");
          const collapsed = () => !filtering() && settings.collapsed.includes(key);
          const branchKey = (id: number) => `${key}:${id}`;
          const forced = (id: number) => filtering() || !tree().matching.has(id);
          const isOpen = (id: number) => forced(id) || expanded().has(branchKey(id));
          const [count, setCount] = createSignal(100);
          const page = createMemo(() => {
            const roots: number[] = [], children = new Map<number, number[]>();
            const reveal = inventory.reveal();
            const path = new Set<number>();
            if (reveal?.key === key) {
              for (let id: number | undefined = reveal.id; id; id = tree().byId.get(id)?.parentId) path.add(id);
            }
            let remaining = count();
            let more = false;
            function visit(items: IssueRow[], ids: number[]) {
              for (const { id } of items) {
                if (remaining <= 0 && !path.has(id)) {
                  more = true;
                  if (!path.size) return;
                  continue;
                }
                path.delete(id);
                ids.push(id);
                remaining--;
                const branch = tree().children.get(id);
                if (!branch?.matches.length || !isOpen(id)) continue;
                const nested: number[] = [];
                children.set(id, nested);
                visit(branch.matches, nested);
              }
            }
            visit(tree().roots, roots);
            return { roots, children, more };
          });
          let body!: HTMLDivElement;
          function Row(id: number, action?: () => JSX.Element) {
            const name = issueKey(target, id);
            const issue = createMemo<IssueRow>(previous => tree().byId.get(id) ?? previous!);
            const status = createMemo(() => issue().status);
            const assigned = createMemo(() => issue().assigned);
            const starting = createMemo(() => pending().get(branchKey(id)));
            const indicator = createMemo(() => {
              if (starting()) return { state: "creating", label: "Creating session" };
              const session = assigned() && sessions().get(assigned()!);
              if (!session || session.machineId !== target.machineId || session.cwd !== target.cwd) return;
              const dot = sessionIndicator(session);
              if (dot.state === "working" || dot.state === "attention" || dot.state === "unread" || dot.state === "waiting") return dot;
            });
            return <InventoryRow shellProps={{ class: "issue-tree-row sidebar-issue" }} data-issue-key={name} data-assigned={assigned()} title={issue().title}
              data-pending-session={starting()}
              data-parent-id={issue().parentId} data-context={!tree().matching.has(id) ? "" : undefined}
              tooltip={false} aria-description={`${name}, ${status()}`}
              selected={selected(`/i/${id}`)}
              leadingAction={<QuickIssueStatus issue={issue()} disabled={false}
                change={(status, note) => void inventory.changeStatus(key, issue(), status, note)} />}
              meta={<Show when={indicator()}>{dot => <SessionIndicator state={dot().state} label={dot().label} />}</Show>}
              action={action?.()}
              onClick={() => props.open(key, id, assigned())} />;
          }
          function Branch(id: number, depth: number): JSX.Element {
            const branch = createMemo(() => tree().children.get(id));
            const open = createMemo(() => isOpen(id));
            const fold = createInventoryFold(open, value => {
              const token = branchKey(id);
              setView("issueSidebar", "expandedIssues", keys => value
                ? [...keys, token].slice(-1000) : keys.filter(item => item !== token));
            });
            const children = createMemo<number[]>(previous => open() ? page().children.get(id) ?? [] :
              fold.mounted() ? previous : [], [], { equals: sameOrder });
            const action = createMemo(() => !!branch()?.matches.length && !forced(id) &&
              <Button class="row-fold sidebar-issue-fold" aria-expanded={open()} onClick={fold.toggle}
                aria-label={`${open() ? "Collapse" : "Expand"} sub-issues of ${tree().byId.get(id)?.title}`}
                aria-description={`${branch()?.done} of ${branch()?.total} completed`}><Icon name="caret" /></Button>);
            return <div>
              {Row(id, action)}
              <Show when={branch()?.matches.length}>
                <div ref={fold.ref} class="inventory-list issue-branch fold-body" inert={!open()} style={{ "--issue-depth": depth + 1 }}>
                  <For each={children()}>{child => Branch(child, depth + 1)}</For>
                </div>
              </Show>
            </div>;
          }
          return <section class="project-group" data-project-key={key}>
            <div class="project-heading inventory-row-shell">
              <Button class="inventory-row project-toggle" aria-expanded={!collapsed()} aria-disabled={filtering()}
                aria-label={`${collapsed() ? "Expand" : "Collapse"} ${group().label}`} aria-description={`${tree().matching.size} matching issues`}
                onClick={event => {
                  if (!filtering()) toggleInventorySection(body, event, () =>
                    setView("issueSidebar", "collapsed", ids => collapsed() ? ids.filter(id => id !== key) : [...ids, key].slice(-1000)));
                }}><ProjectLeading id={key} /><Icon name="caret" /></Button>
              <Button class="inventory-row project-open" aria-description={group().path} onClick={() => props.open(key)}>
                <span class="project-name">{group().label}</span>
                <Show when={matches().some(({ key: id }) => id !== key && inventory.groups().get(id)?.label === group().label)}>
                  <span class="card-machine">{group().machine}</span>
                </Show>
              </Button>
            </div>
            <div ref={body} class="inventory-list project-sessions fold-body" inert={collapsed()}>
              <For each={page().roots}>{id => Branch(id, 0)}</For>
              <Show when={page().more}><Button class="button text-button" onClick={() => setCount(n => n + 100)}>Show more issues</Button></Show>
            </div>
          </section>;
        }}</For>
      </div>
      <Show when={!matches().length && !inventory.failed()}>
        <Show when={inventory.loading()} fallback={<EmptyState role="status" title="No matching issues" />}>
          <LoadingPlaceholder variant="sidebar" label="Loading issues" />
        </Show>
      </Show>
      <Show when={inventory.failed()}>
        <Button class="button text-button" onClick={() => setView("projectRefresh", n => n + 1)}>Could not load some projects. Retry</Button>
      </Show>
      <Show when={inventory.more()}><Button class="button text-button" onClick={inventory.next}>Show more projects</Button></Show>
    </div>
  </>;
}
