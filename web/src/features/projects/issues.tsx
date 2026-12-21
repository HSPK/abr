import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import { Portal } from "solid-js/web";
import { issueKey, issueStatuses, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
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
  createEffect(on(() => view.compact, () => setPanel(undefined), { defer: true }));
  const [creating, setCreating] = createSignal<Pick<ProjectIssue, "status" | "parentId" | "milestoneId">>();
  const [collapsed, setCollapsed] = createSignal(new Set<number>());
  const tree = createMemo(() => issueHierarchy(visited() ? props.plan.issues : [], props.milestoneId));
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

  function Row(row: { id: number; child?: boolean }) {
    const issue = () => tree().byId.get(row.id)!;
    const key = issueKey(props.project, row.id);
    const children = () => tree().children.get(row.id);
    const parent = () => tree().byId.get(issue().parentId ?? 0);
    return <div class="issue-row" data-issue-id={row.id} data-child={row.child} data-status={issue().status}>
      <Show when={!board() && children()?.length}>
        <Button class="button icon-button issue-fold" aria-label={`Sub-issues of ${issue().title}`}
          aria-expanded={!collapsed().has(row.id)} onClick={() => toggle(row.id)}><Icon name="chevron" /></Button>
      </Show>
      <IssueMenus compact issue={issue()} disabled={props.disabled} change={(patch, note) => {
        const current = tree().byId.get(row.id);
        if (current && !props.disabled) void props.save(updateIssue(props.plan, recordActivity({ ...current, ...patch }, note)));
      }}>
        <Show when={!board()}><span class="issue-key">{key}</span></Show>
      </IssueMenus>
      <button type="button" class="issue-open" classList={{ "inventory-row": !board() }} aria-label={`Open issue ${issue().title}`}
        onClick={() => props.openIssue(row.id)}>
        <Show when={board()}><span class="issue-key">{key}</span></Show>
        <span class="issue-name" classList={{ "inventory-title": !board() }} ref={textHint}>{issue().title}</span>
        <Show when={board() && parent()}>{item => <span class="issue-parent-key" title={item().title}>
          <Icon name="fork" />{issueKey(props.project, item().id)}
        </span>}</Show>
        <Show when={issue().labels.length}>
          <span class="issue-tags"><For each={issue().labels}>{label => <span>{label}</span>}</For></span>
        </Show>
        <Show when={issue().dueDate}>{date => <time dateTime={date()}>{date()}</time>}</Show>
      </button>
    </div>;
  }

  function Group(group: { status: ProjectIssue["status"] }) {
    const [folded, setFolded] = createSignal(false);
    const ids = createMemo(() => {
      const { roots, matching, byId } = tree();
      return (board() ? [...matching] : roots).filter(id => byId.get(id)?.status === group.status);
    });
    return <Show when={board() || ids().length}>
      <section class={board() ? "issue-column" : "issue-group"} aria-label={group.status} data-status={group.status}>
        <div class="issue-column-heading">
          <h3><Button class="issue-group-toggle" aria-label={`Toggle ${group.status} issues`} aria-expanded={!folded()}
            onClick={() => setFolded(!folded())}>
            <Icon name="chevron" /><IssueStatusIcon status={group.status} />{group.status}
            <span>{ids().length}</span>
          </Button></h3>
          <Button class="button icon-button" title={`New issue in ${group.status}`} aria-label={`New issue in ${group.status}`}
            disabled={props.disabled || full()} onClick={() => { setFolded(false); create(group.status); }}><Icon name="plus" /></Button>
        </div>
        <Show when={!folded()}>
          <div classList={{ "inventory-list issue-list": !board(), "issue-cards": board() }}>
            <For each={ids()}>{id =>
              <>
                <Row id={id} />
                <Show when={!board() && tree().children.has(id) && !collapsed().has(id)}>
                  <For each={tree().children.get(id)}>{child => <Row id={child} child />}</For>
                </Show>
              </>
            }</For>
          </div>
        </Show>
      </section>
    </Show>;
  }

  return <section class="project-issues" aria-label="Project issues">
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
    <Show when={visited()}><div class="issue-workspace">
      <Show when={props.ready} fallback={<div class="issue-insights" hidden={!showPanel()} aria-hidden="true" />}>
        <IssueInsights {...props} hidden={!showPanel()} filtered={() => { if (view.compact) setPanel(false); }} />
      </Show>
      <div class="issue-browser" ref={rows}>
        <Show when={props.ready}>
          <Show when={!board() && !tree().roots.length}>
            <p class="project-empty">{milestone() ? "No issues in this milestone" : "No issues yet"}</p>
          </Show>
          <div ref={groups} classList={{ "issue-board": board() }}>
            <For each={issueStatuses}>{status => <Group status={status} />}</For>
          </div>
        </Show>
      </div>
    </div></Show>
    <Show keyed when={props.ready && !creating() && props.issueId}>{id =>
      <IssueDetail planning={props} id={id} close={close} full={full()} addChild={parent => create("Todo", parent)} />
    }</Show>
    <Show keyed when={creating()}>{draft =>
      <CreateIssue planning={props} request={props.request} initial={draft} target={props.project} close={close} />
    }</Show>
  </section>;
}
