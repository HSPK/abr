import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import { Portal } from "solid-js/web";
import { issueKey, issueStatuses, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { PaneResize, paneWidth } from "../../components/pane-resize.tsx";
import { view } from "../../app/state.ts";
import { textHint } from "../../shared/text-hint.ts";
import { IssueInsights, type IssueWorkspace } from "./issue-insights.tsx";
import { IssueDetail } from "./issues-detail.tsx";
import { CreateIssue } from "./issue-create.tsx";
import { IssueMenus, IssueStatusIcon } from "./issues-fields.tsx";
import { issueHierarchy, recordActivity, updateIssue } from "./issues-model.ts";
import "./issues.css";

export function Issues(props: IssueWorkspace & { toolbar: HTMLDivElement; active: boolean; ready: boolean }) {
  const visited = createMemo<boolean>(previous => previous || props.active, false);
  const [board, setBoard] = createSignal(false);
  const [panel, setPanel] = createSignal<boolean>();
  const showPanel = () => panel() ?? !view.compact;
  const [preferredWidth, setPreferredWidth] = createSignal<number | null>(null);
  let container!: HTMLElement;
  const size = paneWidth(() => container, preferredWidth, 320, 256, Infinity, 334);
  createEffect(on(() => view.compact, () => setPanel(undefined), { defer: true }));
  const [creating, setCreating] = createSignal<Pick<ProjectIssue, "status" | "parentId" | "milestoneId">>();
  const [collapsed, setCollapsed] = createSignal(new Set<number>());
  const tree = createMemo(() => issueHierarchy(visited() ? props.plan.issues : [], props.milestoneId));
  // Keep a single keyed list per status. List counts exclude the children displayed below each root.
  const sections = createMemo(() => {
    const { roots, matching, byId, children } = tree();
    const cards = board();
    const result = new Map(issueStatuses.map(status => [status, { count: 0, ids: [] as number[], hasChildren: false }]));
    for (const id of cards ? matching : roots) {
      const section = result.get(byId.get(id)!.status)!;
      section.count++;
      section.ids.push(id);
      const nested = !cards && children.get(id);
      if (nested) {
        section.hasChildren = true;
        if (!collapsed().has(id)) section.ids.push(...nested);
      }
    }
    return result;
  });
  const full = () => props.plan.issues.length >= 500 || props.plan.nextIssue >= 999999999;
  const milestone = () => props.plan.milestones.find(item => item.id === props.milestoneId);
  let boardScroll = 0;
  let groups: HTMLDivElement | undefined;
  let rows: HTMLDivElement | undefined;

  function switchLayout(next: boolean) {
    if (next === board()) return;
    if (groups && board()) boardScroll = groups.scrollLeft;
    setBoard(next);
    if (groups && next) groups.scrollLeft = boardScroll;
  }

  createEffect(on(() => view.projectRoute, () => setCreating(undefined), { defer: true }));
  createEffect(on(() => props.milestoneId, () => setCollapsed(new Set<number>()), { defer: true }));

  function create(status: ProjectIssue["status"] = "Todo", parentId?: number) {
    if (props.disabled || full()) return;
    const inherited = parentId && tree().byId.get(parentId)?.milestoneId;
    setCreating({ status, parentId, milestoneId: inherited === props.milestoneId ? undefined : props.milestoneId });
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
    const issue = () => tree().byId.get(id)!;
    const key = issueKey(props.project, id);

    function metadata() {
      const { parentId, labels, dueDate } = issue();
      const parent = parentId && board() ? tree().byId.get(parentId) : undefined;
      if (!parent && !labels.length && !dueDate) return;
      return <>
        {parent && <span class="issue-parent-key" title={parent.title}>
          <Icon name="fork" />{issueKey(props.project, parent.id)}
        </span>}
        {labels.length > 0 && <span class="issue-tags">{labels.map(label => <span>{label}</span>)}</span>}
        {dueDate && <time dateTime={dueDate}>{dueDate}</time>}
      </>;
    }

    return <div class="issue-row" data-issue-id={id} data-child={!board() && issue().parentId ? true : undefined}
      data-status={issue().status}>
      {!board() && tree().children.has(id) &&
        <Button class="button icon-button issue-fold" aria-label={`Sub-issues of ${issue().title}`}
          aria-expanded={!collapsed().has(id)} onClick={() => toggle(id)}><Icon name="chevron" /></Button>}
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

  function Group(group: { status: ProjectIssue["status"] }) {
    const [folded, setFolded] = createSignal(false);
    const section = () => sections().get(group.status)!;
    return <Show when={board() || section().count}>
      <section class={board() ? "issue-column" : "issue-group"} aria-label={group.status} data-status={group.status}>
        <div class="issue-column-heading">
          <h3><Button class="issue-group-toggle" aria-label={`Toggle ${group.status} issues`} aria-expanded={!folded()}
            onClick={() => setFolded(!folded())}>
            <Icon name="chevron" /><IssueStatusIcon status={group.status} />{group.status}
            <span>{section().count}</span>
          </Button></h3>
          <Button class="button icon-button" title={`New issue in ${group.status}`} aria-label={`New issue in ${group.status}`}
            disabled={props.disabled || full()} onClick={() => { setFolded(false); create(group.status); }}><Icon name="plus" /></Button>
        </div>
        <Show when={!folded()}>
          <div class={board() ? "issue-cards" : "inventory-list issue-list"} data-has-children={section().hasChildren}>
            <For each={section().ids}>{Row}</For>
          </div>
        </Show>
      </section>
    </Show>;
  }

  return <section ref={container} class="project-issues" aria-label="Project issues">
    <Portal mount={props.toolbar}>
      <Button class="button icon-button issue-new" aria-label="New issue" title={full() ? "Issue limit reached" : "New issue"}
        disabled={props.disabled || full()} onClick={() => create()}><Icon name="plus" /></Button>
      <Show when={props.active}><div class="plan-actions issue-toolbar">
        <Button class="button icon-button issue-list-toggle" title="List" aria-label="List" aria-pressed={!board()}
          onClick={() => switchLayout(false)}><Icon name="list" /></Button>
        <Button class="button icon-button issue-board-toggle" title="Board" aria-label="Board" aria-pressed={board()}
          onClick={() => switchLayout(true)}><Icon name="grid" /></Button>
        <Button class="button icon-button issue-insights-toggle" title="Project insights" aria-label="Project insights"
          aria-expanded={showPanel()} aria-controls="issue-insights" onClick={() => setPanel(!showPanel())}><Icon name="sidebar" /></Button>
      </div></Show>
    </Portal>
    <Show when={visited()}><div class="issue-workspace" style={{ "--insights-width": `${size.width()}px` }}>
      <Show when={props.ready} fallback={<div class="issue-insights" hidden={!showPanel()} aria-hidden="true" />}>
        <IssueInsights {...props} hidden={!showPanel()} filtered={() => { if (view.compact) setPanel(false); }} />
      </Show>
      <div class="issue-browser" id="issue-browser" ref={rows}>
        <Show when={props.ready}>
          <Show when={!board() && !tree().roots.length}>
            <p class="project-empty">{milestone() ? "No issues in this milestone" : "No issues yet"}</p>
          </Show>
          <div ref={groups} classList={{ "issue-board": board() }}>
            <For each={issueStatuses}>{status => <Group status={status} />}</For>
          </div>
        </Show>
      </div>
      <PaneResize label="Resize project insights" controls="issue-browser issue-insights" direction="left"
        width={size.width()} min={size.min} max={size.max()} preferred={preferredWidth()} change={setPreferredWidth}
        disabled={!showPanel() || !props.active} />
    </div></Show>
    <Show keyed when={props.ready && !creating() && props.issueId}>{id =>
      <IssueDetail planning={props} id={id} close={close} full={full()} addChild={parent => create("Todo", parent)} />
    }</Show>
    <Show keyed when={creating()}>{draft =>
      <CreateIssue planning={props} request={props.request} initial={draft} target={props.project} close={close} />
    }</Show>
  </section>;
}
