import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import { Portal } from "solid-js/web";
import { issueKey, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { PaneResize, paneWidth } from "../../components/pane-resize.tsx";
import { view } from "../../app/state.ts";
import { textHint } from "../../shared/text-hint.ts";
import { IssueInsights, type IssueWorkspace } from "./issue-insights.tsx";
import { IssueDetail } from "./issues-detail.tsx";
import { CreateIssue } from "./issue-create.tsx";
import { IssueMenus, IssueStatusIcon } from "./issues-fields.tsx";
import { recordActivity, updateIssue } from "./issues-model.ts";
import { issueHierarchy, issuePreferences, issueSections, type IssueDisplay, type IssueFilters } from "./issue-view.ts";
import { IssueToolbar } from "./issue-toolbar.tsx";
import "./issues.css";

export function Issues(props: IssueWorkspace & { issueHost: HTMLDivElement; toolbar: HTMLDivElement; active: boolean; ready: boolean }) {
  const visited = createMemo<boolean>(previous => previous || props.active, false);
  const { display, change } = issuePreferences(view.projectId);
  const board = createMemo(() => display().board);
  const [filters, setFilters] = createSignal<IssueFilters>({});
  const [expanded, setExpanded] = createSignal(false);
  const [panel, setPanel] = createSignal<boolean>();
  const showPanel = () => panel() ?? !view.compact;
  const [preferredWidth, setPreferredWidth] = createSignal<number | null>(null);
  let container!: HTMLElement;
  const size = paneWidth(() => container, preferredWidth, 320, 256, Infinity, 334);
  createEffect(on(() => view.compact, () => setPanel(undefined), { defer: true }));
  const [creating, setCreating] = createSignal<Partial<ProjectIssue>>();
  const [collapsed, setCollapsed] = createSignal(new Set<number>());
  const tree = createMemo(() => issueHierarchy(visited() ? props.plan.issues : [], props.milestoneId, filters(), display()));
  const groupsView = createMemo(() => issueSections(tree(), props.plan.milestones, display(), collapsed()));
  const full = () => props.plan.issues.length >= 500 || props.plan.nextIssue >= 999999999;
  const emptyMessage = () => {
    if (!props.plan.issues.length) return "No issues yet";
    if (Object.values(filters()).some(Boolean) || display().completed !== "All" || !display().children) return "No matching issues";
    return "No issues in this milestone";
  };
  let boardScroll = 0;
  let groups: HTMLDivElement | undefined;
  let rows: HTMLDivElement | undefined;

  function configure(patch: Partial<IssueDisplay>) {
    if (patch.board === board()) return;
    if (groups && patch.board === false) boardScroll = groups.scrollLeft;
    change(patch);
    if (groups && patch.board) groups.scrollLeft = boardScroll;
  }

  createEffect(on(() => view.projectRoute, () => setCreating(undefined), { defer: true }));
  createEffect(() => { if (!props.issueId) setExpanded(false); });
  createEffect(on(() => props.milestoneId, () => setCollapsed(new Set<number>()), { defer: true }));

  function create(initial: Partial<ProjectIssue> = {}) {
    if (props.disabled || full()) return;
    const { parentId } = initial;
    const inherited = parentId && tree().byId.get(parentId)?.milestoneId;
    setCreating({ milestoneId: inherited === props.milestoneId ? undefined : props.milestoneId, ...initial });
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

  function toggle(id: number) {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function Row(id: number) {
    const issue = createMemo(() => tree().byId.get(id)!);
    const nested = createMemo(() => !board() && !!issue().parentId && tree().matching.has(issue().parentId!));
    const key = issueKey(props.project, id);

    function metadata() {
      const { parentId, labels, dueDate } = issue();
      const parent = parentId && !nested() ? tree().byId.get(parentId) : undefined;
      if (!parent && !labels.length && !dueDate) return;
      return <>
        {parent && <span class="issue-parent-key" title={parent.title}>
          <Icon name="fork" />{issueKey(props.project, parent.id)}
        </span>}
        {labels.length > 0 && <span class="issue-tags">{labels.map(label => <span>{label}</span>)}</span>}
        {dueDate && <time dateTime={dueDate}>{dueDate}</time>}
      </>;
    }

    return <div class="issue-row" data-issue-id={id} data-child={nested() || undefined}
      data-status={issue().status}>
      {!board() && tree().children.has(id) &&
        <Button class="button icon-button issue-fold" aria-label={`Sub-issues of ${issue().title}`}
          aria-expanded={!collapsed().has(id)} onClick={() => toggle(id)}><Icon name="chevron" /></Button>}
      <Button class="button icon-button issue-open-full" aria-label={`Open ${issue().title} in full page`}
        title="Open in full page" onClick={() => { setExpanded(true); props.openIssue(id); }}>
        <Icon name="expand" />
      </Button>
      <IssueMenus compact issue={issue()} disabled={props.disabled} change={(patch, note) => {
        const current = tree().byId.get(id);
        if (current && !props.disabled) void props.save(updateIssue(props.plan, recordActivity({ ...current, ...patch }, note)));
      }}>
        {!board() && <span class="issue-key">{key}</span>}
      </IssueMenus>
      <button type="button" class={board() ? "issue-open" : "issue-open inventory-row"}
        aria-label={`Open issue ${issue().title}`} onClick={() => props.openIssue(id)}>
        {board() && <span class="issue-key">{key}</span>}
        <span class={board() ? "issue-name" : "issue-name inventory-title"} ref={textHint}>{issue().title}</span>
        {metadata()}
      </button>
    </div>;
  }

  function Group(key: string) {
    const [folded, setFolded] = createSignal(false);
    const section = () => groupsView().sections.get(key)!;
    const status = () => section().initial.status;
    const subgroups = createMemo(() => [...groupsView().secondary.keys()].filter(id => section()?.rows.has(id)));
    return <Show when={board() || section().count}>
      <section class={board() ? "issue-column" : "issue-group"} aria-label={section().label} data-status={status()}>
        <div class="issue-column-heading">
          <h3><Button class="issue-group-toggle" aria-label={`Toggle ${section().label} issues`} aria-expanded={!folded()}
            onClick={() => setFolded(!folded())}>
            <Icon name="chevron" /><Show when={status()}>{value => <IssueStatusIcon status={value()} />}</Show>
            <span class="issue-group-name">{section().label}</span>
            <span>{section().count}</span>
          </Button></h3>
          <Button class="button icon-button" title={`New issue in ${section().label}`} aria-label={`New issue in ${section().label}`}
            disabled={props.disabled || full()} onClick={() => { setFolded(false); create(section().initial); }}><Icon name="plus" /></Button>
        </div>
        <Show when={!folded()}>
          <div class={board() ? "issue-cards" : "inventory-list issue-list"} data-has-children={section().hasChildren}>
            <For each={subgroups()}>{id => <>
              <Show when={display().subgroup !== "No grouping"}>
                <h4 class="issue-subgroup">{groupsView().secondary.get(id)!.label}</h4>
              </Show>
              <For each={section().rows.get(id)}>{Row}</For>
            </>}</For>
          </div>
        </Show>
      </section>
    </Show>;
  }

  return <section ref={container} class="project-issues" aria-label="Project issues">
    <Portal mount={props.toolbar}>
      <Button class="button icon-button issue-new" aria-label="New issue" title={full() ? "Issue limit reached" : "New issue"}
        disabled={props.disabled || full()} onClick={() => create()}><Icon name="plus" /></Button>
      <Show when={props.active}>
        <IssueToolbar planning={props} display={display()} change={configure} filters={filters()} filter={setFilters}
          panel={showPanel()} togglePanel={() => setPanel(!showPanel())} />
      </Show>
    </Portal>
    <Show when={visited()}><div class="issue-workspace" style={{ "--insights-width": `${size.width()}px` }}>
      <Show when={props.ready} fallback={<div class="issue-insights" hidden={!showPanel()} aria-hidden="true" />}>
        <IssueInsights {...props} hidden={!showPanel()} filtered={() => { if (view.compact) setPanel(false); }} />
      </Show>
      <div class="issue-browser" id="issue-browser" ref={rows}>
        <Show when={props.ready}>
          <Show when={!tree().roots.length && (!board() || !groupsView().sections.size)}>
            <p class="project-empty">{emptyMessage()}</p>
          </Show>
          <div ref={groups} classList={{ "issue-board": board() }}>
            <For each={[...groupsView().sections.keys()]}>{Group}</For>
          </div>
        </Show>
      </div>
      <PaneResize label="Resize project insights" controls="issue-browser issue-insights" direction="left"
        width={size.width()} min={size.min} max={size.max()} preferred={preferredWidth()} change={setPreferredWidth}
        disabled={!showPanel() || !props.active} />
    </div></Show>
    <Show keyed when={props.ready && !creating() && props.issueId}>{id =>
      <IssueDetail planning={props} id={id} close={close} full={full()} addChild={parentId => create({ parentId })}
        mount={props.issueHost} expanded={expanded() && !view.compact} toggleExpanded={() => setExpanded(value => !value)} />
    }</Show>
    <Show keyed when={creating()}>{draft =>
      <CreateIssue planning={props} request={props.request} initial={draft} target={props.project} close={close} />
    }</Show>
  </section>;
}
