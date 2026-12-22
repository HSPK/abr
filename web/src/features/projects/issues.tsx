import { For, Show, batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import { issueKey, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import { textHint } from "../../shared/text-hint.ts";
import type { PlanningProps } from "./plan.ts";
import type { ProjectNavigation } from "./navigation.ts";
import { IssueDetail } from "./issues-detail.tsx";
import { CreateIssue } from "./issue-create.tsx";
import { IssueMenus, IssueStatusIcon } from "./issues-fields.tsx";
import { issueProgress, recordActivity, updateIssue } from "./issues-model.ts";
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
  const visited = createMemo<boolean>(previous => previous || props.active, false);
  const { display, change } = issuePreferences(view.projectId);
  const board = createMemo(() => display().board);
  const [filters, setFilters] = createSignal<IssueFilters>(props.navigation.filters);
  createEffect(() => { props.navigation.filters = filters(); });
  const [creating, setCreating] = createSignal<Partial<ProjectIssue>>();
  const { folds } = props.navigation;
  const milestone = createMemo(() => props.milestoneId);
  // Layout and grouping don't change the sorted hierarchy. Refresh rolling date cutoffs as before.
  const hierarchyDisplay = createMemo(display, undefined, {
    equals: (a, b) => a.ordering === b.ordering && a.reverseOrder === b.reverseOrder && a.recent === b.recent &&
      a.children === b.children && a.completed === b.completed && (a.completed === "All" || a.completed === "Hide"),
  });
  const tree = createMemo(() => issueHierarchy(visited() ? props.plan.issues : [], milestone(), filters(), hierarchyDisplay()));
  const groupsView = createMemo(() => issueSections(tree(), props.plan.milestones, display(), folds.rows.collapsed()));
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
  createEffect(on(() => props.active && props.ready, visible => {
    if (visible && rows) rows.scrollTop = props.navigation.scroll.issueRows;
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
      const item = tree().byId.get(id);
      return item ? rowFields(item, previous) : previous!;
    });
    const expanded = () => !folds.rows.collapsed().has(id);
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
      return <>
        {parentId && <span class="issue-parent-key" title={tree().byId.get(parentId)?.title}>
          <Icon name="fork" />{issueKey(props.project, parentId)}
        </span>}
        {labels.length === 1 ? <span class="issue-tags issue-tag">{labels[0]}</span> :
          labels.length > 1 && <span class="issue-tags">{labels.map(label => <span class="issue-tag">{label}</span>)}</span>}
        {dueDate && <time dateTime={dueDate}>{dueDate}</time>}
      </>;
    }

    return <div class="issue-row" data-issue-id={id} data-child={nested() || undefined}
      data-status={issue().status}>
      <span class="issue-key">{key}</span>
      <Show when={prepared()}>
        <Show when={tree().children.has(id)}>
          <Button class="button icon-button issue-fold" aria-label={`Sub-issues of ${issue().title}`}
            aria-expanded={expanded()} onClick={() => folds.rows.setExpanded(id, !expanded())}><Icon name="chevron" /></Button>
        </Show>
        <IssueMenus compact issue={issue()} disabled={props.disabled} change={(patch, note) => {
          const current = tree().byId.get(id);
          if (current && !props.disabled) void props.save(updateIssue(props.plan, recordActivity({ ...current, ...patch }, note)));
        }} />
      </Show>
      <button type="button" class="issue-open inventory-row"
        ref={el => { if (!prepared()) prepareRow(el, () => setPrepared(true)); }}
        onFocus={event => pending.get(event.currentTarget)?.()}
        aria-label={`Open issue ${issue().title}`} onClick={() => props.openIssue(id)}>
        <span class="issue-name inventory-title" ref={textHint}>{issue().title}</span>
        {renderMetadata()}
      </button>
    </div>;
  }

  function Group(key: string) {
    const groupId = () => `${display().grouping}:${key}`;
    const expanded = createMemo(() => !folds.groups.collapsed().has(groupId()));
    const mounted = createMemo<boolean>(seen => seen || expanded(), false);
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
        <For each={ids()}>{Row}</For>
      </>;
    }
    // Keep a place for empty columns so showing them doesn't detach populated groups.
    const visible = createMemo(() => board() || !!section().count);
    return <section hidden={!visible()} class={board() ? "issue-column" : visible() ? "issue-group" : undefined}
      aria-label={section().label} data-status={status()}>
      <Show when={visible()}>
        <div class="issue-column-heading">
          <h3><Button class="issue-group-toggle" aria-label={`Toggle ${section().label} issues`} aria-expanded={expanded()}
            onClick={() => folds.groups.setExpanded(groupId(), !expanded())}>
            <Icon name="chevron" /><Show when={status()}>{value => <IssueStatusIcon status={value()} />}</Show>
            <Show when={display().grouping === "Milestone"}>
              <MilestoneMark percent={key ? issueProgress(props.plan, key).percent : undefined} />
            </Show>
            <span class="issue-group-name">{section().label}</span>
            <span>{section().count}</span>
          </Button></h3>
          <Button class="button icon-button" title={`New issue in ${section().label}`} aria-label={`New issue in ${section().label}`}
            disabled={props.disabled || full()} onClick={() => { folds.groups.setExpanded(groupId(), true); create(section().initial); }}><Icon name="plus" /></Button>
        </div>
        <Show when={mounted()}>
          <div class={board() ? "issue-cards" : "inventory-list issue-list"} hidden={!expanded()} data-has-children={section().hasChildren}>
            <For each={subgroups()}>{Subgroup}</For>
          </div>
        </Show>
      </Show>
    </section>;
  }

  return <section class="project-issues" aria-label="Project issues">
    <Portal mount={props.toolbar}>
      <Button class="button icon-button issue-new" aria-label="New issue" title={full() ? "Issue limit reached" : "New issue"}
        disabled={props.disabled || full()} onClick={() => create()}><Icon name="plus" /></Button>
      <Show when={props.active}>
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
