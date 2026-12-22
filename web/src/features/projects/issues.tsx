import { For, Show, batch, createEffect, createMemo, createRenderEffect, createSelector, createSignal, mapArray, on, onCleanup, untrack } from "solid-js";
import { Portal } from "solid-js/web";
import { issueKey, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { createInventoryFold, toggleInventorySection } from "../../components/inventory.tsx";
import { view } from "../../app/state.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import { placeRows } from "../../shared/ordered-rows.ts";
import { textHint } from "../../shared/text-hint.ts";
import type { PlanningProps } from "./plan.ts";
import type { ProjectNavigation } from "./navigation.ts";
import { IssueDetail } from "./issues-detail.tsx";
import { CreateIssue } from "./issue-create.tsx";
import { IssueMenus, IssueStatusIcon } from "./issues-fields.tsx";
import { issueIndex, issueProgress, recordActivity, updateIssue } from "./issues-model.ts";
import { MilestoneMark } from "./milestones.tsx";
import { issueHierarchy, issuePreferences, issueSections, type IssueDisplay, type IssueFilters } from "./issue-view.ts";
import { IssueToolbar } from "./issue-toolbar.tsx";
import "./issues.css";

type RowFields = Pick<ProjectIssue, "id" | "title" | "status" | "priority" | "parentId" | "labels" | "dueDate">;

// Validation creates fresh objects for the entire project on both optimistic and confirmed saves.
function rowFields(item: ProjectIssue, previous?: RowFields): RowFields {
  const { id, title, status, priority, parentId, labels, dueDate } = item;
  if (previous && previous.title === title && previous.status === status && previous.priority === priority &&
      previous.parentId === parentId && previous.dueDate === dueDate && sameOrder(previous.labels, labels)) return previous;
  return { id, title, status, priority, parentId, labels, dueDate };
}

export function Issues(props: PlanningProps & {
  navigation: ProjectNavigation; issueHost: HTMLDivElement; toolbar: HTMLDivElement; active: boolean; ready: boolean;
  notify(message: string): void;
}) {
  const visited = createMemo<boolean>(previous => previous || props.active && !props.issueId, false);
  const { display, change } = issuePreferences(view.projectId);
  const board = createMemo(() => display().board);
  const [filters, setFilters] = createSignal<IssueFilters>(props.navigation.filters);
  createEffect(() => { props.navigation.filters = filters(); });
  const [creating, setCreating] = createSignal<Partial<ProjectIssue>>();
  const { folds } = props.navigation;
  // Leaving a filtered list clears the route, not the retained tab's reading window.
  const milestone = createMemo<string | undefined>(previous => props.active ? props.milestoneId : previous);
  // Layout and grouping don't change the sorted hierarchy. Refresh rolling date cutoffs as before.
  const hierarchyDisplay = createMemo(display, undefined, {
    equals: (a, b) => a.ordering === b.ordering && a.reverseOrder === b.reverseOrder && a.recent === b.recent &&
      a.children === b.children && a.completed === b.completed && (a.completed === "All" || a.completed === "Hide"),
  });
  // The detail surface covers the list. Apply its edits together on return,
  // before restoring focus, rather than regrouping behind every field edit.
  const list = createMemo<Pick<PlanningProps["plan"], "issues" | "milestones"> | undefined>(previous => {
    if (!visited() || !props.ready) return;
    if (props.issueId && previous) return previous;
    const { issues, milestones } = props.plan;
    return previous?.issues === issues && previous.milestones === milestones ? previous : { issues, milestones };
  });
  const listIssues = createMemo(() => list()?.issues ?? []);
  const tree = createMemo(() => issueHierarchy(listIssues(), milestone(), filters(), hierarchyDisplay()));
  const byId = createMemo(() => tree().byId);
  // Only potential parents need to track the filtered hierarchy for fold controls.
  const parents = createMemo(() => issueIndex(listIssues()).hasChildren);
  const editing = createSelector(() => props.issueId);
  // Without nested matches the board and list have identical buckets and row order.
  const sectionDisplay = createMemo(() => {
    const layout = display();
    return layout.board && !tree().children.size ? { ...layout, board: false } : layout;
  }, undefined, {
    equals: (a, b) => a.board === b.board && a.grouping === b.grouping && a.subgroup === b.subgroup &&
      a.reverseGroups === b.reverseGroups && a.completed === b.completed,
  });
  const groupsView = createMemo(() => issueSections(tree(), list()?.milestones ?? [], sectionDisplay()));
  const groupKeys = createMemo(() => [...groupsView().sections.keys()], undefined, { equals: sameOrder });
  const full = () => props.plan.issues.length >= 500 || props.plan.nextIssue >= 999999999;
  const emptyMessage = () => {
    if (!props.plan.issues.length) return "No issues yet";
    if (Object.values(filters()).some(Boolean) || display().completed !== "All" || !display().children) return "No matching issues";
    return "No issues in this milestone";
  };
  let boardScroll = 0;
  let groups: HTMLDivElement | undefined;
  let rows: HTMLDivElement | undefined;
  const pending = new Map<Element, () => void>();
  let observer: ResizeObserver | IntersectionObserver | undefined;
  createEffect(on(board, cards => {
    // Lists skip layout of distant titles, so their first size arrives before paint.
    // Cards always lay out their titles; only nearby cards need the absolute menus.
    const margin = { rootMargin: "240px", scrollMargin: "240px" };
    observer = cards
      ? new IntersectionObserver(entries => batch(() => {
        for (const entry of entries) if (entry.isIntersecting) pending.get(entry.target)?.();
      }), margin)
      : new ResizeObserver(entries => batch(() => {
        for (const entry of entries) if (entry.contentRect.height) pending.get(entry.target)?.();
      }));
    for (const element of pending.keys()) observer.observe(element);
    onCleanup(() => observer?.disconnect());
  }));
  function prepareRow(element: HTMLButtonElement, mount: () => void) {
    function stop() {
      observer?.unobserve(element);
      pending.delete(element);
    }
    pending.set(element, () => { stop(); mount(); });
    observer?.observe(element);
    onCleanup(stop);
  }
  createEffect(on(() => visited() && props.active && props.ready, visible => {
    if (visible && rows && props.navigation.scroll.issueRows) rows.scrollTop = props.navigation.scroll.issueRows;
  }));

  function configure(patch: Partial<IssueDisplay>) {
    if (patch.board === board()) return;
    if (groups && patch.board === false) boardScroll = groups.scrollLeft;
    change(patch);
    if (groups && patch.board && boardScroll) groups.scrollLeft = boardScroll;
  }

  createEffect(on(() => view.projectRoute, () => setCreating(undefined), { defer: true }));

  function create(initial: Partial<ProjectIssue> = {}) {
    if (props.disabled || full()) return;
    setCreating({ milestoneId: props.milestoneId, ...initial });
  }

  function close() {
    const id = props.issueId;
    if (creating()) {
      setCreating(undefined);
      return;
    }
    props.openIssue();
    queueMicrotask(() => {
      if (!rows?.isConnected) return;
      const target = rows.querySelector<HTMLElement>(`[data-issue-id="${id}"] .issue-open`) ??
        props.toolbar.querySelector<HTMLElement>(".issue-new");
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }

  function Row(id: number) {
    const issue = createMemo<RowFields>(previous => {
      const item = byId().get(id);
      return item ? rowFields(item, previous) : previous!;
    });
    // Keep the optimistic title in sync without redrawing covered menus or groups.
    const title = createMemo(() => editing(id) ? issueIndex(props.plan.issues).byId.get(id)?.title ?? issue().title : issue().title);
    const hasBranch = createMemo(() => parents().has(id) && tree().children.has(id) && !board());
    const branch = createMemo(() => {
      if (!hasBranch()) return;
      const expanded = createMemo(() => !folds.rows.collapsed().has(id));
      const fold = createInventoryFold(expanded, open => folds.rows.setExpanded(id, open));
      const body = <div class="issue-branch fold-body" ref={fold.ref} inert={!expanded()} /> as HTMLDivElement;
      const children = createMemo(() => fold.mounted() ? tree().children.get(id) ?? [] : [], [], { equals: sameOrder });
      return { toggle: fold.toggle, body, expanded, children };
    });
    const nested = () => issue().parentId && tree().matching.has(issue().parentId!);
    const key = issueKey(props.project, id);
    // Keep searchable text and variable-height card content mounted across layouts.
    // Only defer controls, which don't contribute to the height of either layout.
    const [prepared, setPrepared] = createSignal(props.plan.issues.length <= 48);
    const metadata = createMemo(() => {
      const { parentId, labels, dueDate } = issue();
      return { parentId, labels, dueDate };
    }, undefined, { equals: (a, b) => a.parentId === b.parentId && a.dueDate === b.dueDate && sameOrder(a.labels, b.labels) });

    function renderMetadata() {
      const { parentId, labels, dueDate } = metadata();
      const parentTitle = parentId ? createMemo(() => byId().get(parentId)?.title) : undefined;
      return <>
        {parentId && <span class="issue-parent-key" title={parentTitle?.()}>
          <Icon name="fork" />{issueKey(props.project, parentId)}
        </span>}
        {labels.length === 1 ? <span class="issue-tags issue-tag">{labels[0]}</span> :
          labels.length > 1 && <span class="issue-tags">{labels.map(label => <span class="issue-tag">{label}</span>)}</span>}
        {dueDate && <time dateTime={dueDate}>{dueDate}</time>}
      </>;
    }

    const row = <div class="issue-row" data-issue-id={id} data-child={nested() || undefined}
      data-status={issue().status}>
      <span class="issue-key">{key}</span>
      <Show when={prepared()}>
        <IssueMenus compact issue={issue()} disabled={props.disabled} change={(patch, note) => {
          const current = byId().get(id);
          if (current && !props.disabled) void props.save(updateIssue(props.plan, recordActivity({ ...current, ...patch }, note)));
        }} />
      </Show>
      <button type="button" class="issue-open inventory-row"
        ref={el => { if (!prepared()) prepareRow(el, () => setPrepared(true)); }}
        onFocus={event => pending.get(event.currentTarget)?.()}
        aria-label={`Open issue ${title()}`} onClick={() => props.openIssue(id)}>
        <span class="issue-name inventory-title" ref={textHint}>{title()}</span>
        <Show when={!branch()}>{renderMetadata()}</Show>
      </button>
      <Show when={branch()}>{fold => <>
        <Button class="row-fold issue-fold" aria-label={`Sub-issues of ${issue().title}`}
          aria-expanded={fold().expanded()} onClick={event => fold().toggle(event)}><Icon name="caret" /></Button>
        {renderMetadata()}
      </>}</Show>
    </div> as HTMLDivElement;
    return { row, branch };
  }

  // Rows belong to the issue, not its current column. Once a full snapshot
  // has been rendered, filtering it doesn't need to recreate any controls.
  let complete: ReturnType<typeof byId> | undefined;
  const rowIds = createMemo<number[]>(previous => {
    if (!visited() || !props.ready) {
      complete = undefined;
      return [];
    }
    const index = byId();
    if (complete === index && previous) return previous;
    const ids = [...tree().matching];
    complete = ids.length === index.size ? index : undefined;
    return ids;
  }, [], { equals: sameOrder });
  const elements = mapArray(rowIds, Row);
  const rowIndex = createMemo(() => {
    const nodes = elements();
    return new Map(rowIds().map((id, i) => [id, nodes[i]!]));
  });

  function issueRows(ids: () => number[]) {
    const host = <div class="issue-subgroup-rows" /> as HTMLDivElement;
    // Release the whole group together, including any now-filtered rows.
    onCleanup(() => host.replaceChildren());
    // Populate before restoring scroll. Retained IDs keep their nodes, so an
    // index rebuild for another group doesn't require reconciling this one.
    createRenderEffect((previous: HTMLDivElement[] = []) => {
      const index = untrack(rowIndex), next: HTMLDivElement[] = [];
      const current = ids();
      let count = current.length;
      for (const id of current) {
        const item = index.get(id)!;
        next.push(item.row);
        const branch = item.branch();
        if (!branch) continue;
        const nodes = branch.children().map(child => index.get(child)!.row);
        placeRows(branch.body, Array.from(branch.body.children) as HTMLElement[], nodes);
        next.push(branch.body);
        count += nodes.length;
      }
      host.style.setProperty("--issue-count", String(count));
      placeRows(host, previous, next);
      return next;
    });
    return host;
  }

  function Group(key: string) {
    const groupId = () => `${display().grouping}:${key}`;
    const expanded = createMemo(() => !folds.groups.collapsed().has(groupId()));
    const mounted = createMemo<boolean>(seen => seen || expanded(), false);
    let body!: HTMLDivElement;
    const section = () => groupsView().sections.get(key)!;
    const status = () => section().initial.status;
    const subgroups = createMemo(() => [...groupsView().secondary.keys()].filter(id => section()?.rows.has(id)),
      undefined, { equals: sameOrder });
    function Subgroup(id: string) {
      const ids = createMemo(() => section()?.rows.get(id) ?? [], undefined, { equals: sameOrder });
      return <>
        <Show when={display().subgroup !== "No grouping"}>
          <h4 class="issue-subgroup">
            <Show when={display().subgroup === "Milestone"}>
              <MilestoneMark percent={id ? issueProgress(props.plan, id).percent : undefined} />
            </Show>
            {groupsView().secondary.get(id)!.label}
          </h4>
        </Show>
        {issueRows(ids)}
      </>;
    }
    // Keep a place for empty columns so showing them doesn't detach populated groups.
    const visible = createMemo(() => board() || !!section().count);
    return <section hidden={!visible()} class={board() ? "issue-column" : visible() ? "issue-group" : undefined}
      aria-label={section().label} data-status={status()}>
      <Show when={visible()}>
        <div class="issue-column-heading">
          <h3><Button class="issue-group-toggle" aria-label={`Toggle ${section().label} issues`} aria-expanded={expanded()}
            onClick={event => toggleInventorySection(body, event, () => folds.groups.setExpanded(groupId(), !expanded()))}>
            <Show when={status()}>{value => <IssueStatusIcon status={value()} />}</Show>
            <Show when={display().grouping === "Milestone"}>
              <MilestoneMark percent={key ? issueProgress(props.plan, key).percent : undefined} />
            </Show>
            <span class="issue-group-name">{section().label}</span><Icon name="caret" />
            <span>{section().count}</span>
          </Button></h3>
          <Button class="button chip icon-button" title={`New issue in ${section().label}`} aria-label={`New issue in ${section().label}`}
            disabled={props.disabled || full()} onClick={() => { folds.groups.setExpanded(groupId(), true); create(section().initial); }}><Icon name="plus" /></Button>
        </div>
        <div ref={body} class={board() ? "issue-cards fold-body" : "inventory-list issue-list fold-body"}
          inert={!expanded()} data-has-children={section().hasChildren}>
          <Show when={mounted()}><For each={subgroups()}>{Subgroup}</For></Show>
        </div>
      </Show>
    </section>;
  }

  return <section class="project-issues" aria-label="Project issues">
    <Portal mount={props.toolbar}>
      <Button class="button chip icon-button issue-new" aria-label="New issue" title={full() ? "Issue limit reached" : "New issue"}
        disabled={props.disabled || full()} onClick={() => create()}><Icon name="plus" /></Button>
      <Show when={props.active && visited()}>
        <IssueToolbar planning={props} display={display()} change={configure} filters={filters()} filter={setFilters} />
      </Show>
    </Portal>
    <Show when={visited()}>
      <div class="issue-browser" id="issue-browser" ref={rows}
        onScroll={event => { props.navigation.scroll.issueRows = event.currentTarget.scrollTop; }}>
        <Show when={props.ready}>
          <Show when={!tree().roots.length && (!board() || !groupsView().sections.size)}>
            <p class="project-empty">{emptyMessage()}</p>
          </Show>
          <div ref={groups} classList={{ "issue-board": board() }}>
            <For each={groupKeys()}>{Group}</For>
          </div>
        </Show>
      </div>
    </Show>
    <Show keyed when={props.ready && !creating() && props.issueId}>{id =>
      <IssueDetail planning={props} id={id} close={close} full={full()} mount={props.issueHost}
        childrenOpen={!folds.details.collapsed().has(id)} setChildrenOpen={open => folds.details.setExpanded(id, open)} />
    }</Show>
    <Show keyed when={creating()}>{draft =>
      <CreateIssue planning={props} request={props.request} notify={props.notify} initial={draft} target={props.project} close={close} />
    }</Show>
  </section>;
}
