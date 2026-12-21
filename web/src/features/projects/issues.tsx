import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import { issueKey, issueStatuses, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import type { PlanningProps } from "./plan.ts";
import { IssueDetail } from "./issues-detail.tsx";
import { IssueMenus, IssueStatusIcon } from "./issues-fields.tsx";
import { issueHierarchy, recordActivity, updateIssue } from "./issues-model.ts";
import "./issues.css";

export function Issues(props: PlanningProps) {
  const [board, setBoard] = createSignal(false);
  const [creating, setCreating] = createSignal<ProjectIssue>();
  const [collapsed, setCollapsed] = createSignal(new Set<number>());
  const tree = createMemo(() => issueHierarchy(props.plan.issues, props.milestoneId));
  const full = () => props.plan.issues.length >= 500 || props.plan.nextIssue >= 999999999;
  const milestone = () => props.plan.milestones.find(item => item.id === props.milestoneId);
  let boardScroll = 0;
  let rows: HTMLDivElement | undefined;

  createEffect(on(() => view.projectRoute, () => setCreating(undefined), { defer: true }));
  createEffect(on(() => props.milestoneId, () => setCollapsed(new Set<number>()), { defer: true }));

  function create(status: ProjectIssue["status"] = "Todo", parentId?: number) {
    if (props.disabled || full()) return;
    const inherited = parentId && tree().byId.get(parentId)?.milestoneId;
    setCreating({
      id: props.plan.nextIssue, title: "", description: "", status, priority: "None", labels: [],
      parentId, milestoneId: inherited === props.milestoneId ? undefined : props.milestoneId,
      relations: [], activity: [], sessionIds: [],
    });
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
        rows.closest(".project-issues")?.querySelector<HTMLElement>(".issue-new");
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
    const key = () => issueKey(props.project, row.id);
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
      }} />
      <Button class="issue-open" classList={{ "inventory-row": !board() }} aria-label={`Open issue ${issue().title}`} title={`${key()} · ${issue().title}`}
        onClick={() => props.openIssue(row.id)}>
        <span class="issue-key">{key()}</span>
        <span class="issue-name" classList={{ "inventory-title": !board() }}>{issue().title}</span>
        <Show when={board() && parent()}>{item => <span class="issue-parent-key" title={item().title}>
          <Icon name="fork" />{issueKey(props.project, item().id)}
        </span>}</Show>
        <Show when={issue().labels.length}>
          <span class="issue-tags"><For each={issue().labels}>{label => <span>{label}</span>}</For></span>
        </Show>
        <Show when={issue().dueDate}>{date => <time dateTime={date()}>{date()}</time>}</Show>
      </Button>
    </div>;
  }

  return <section class="project-issues" aria-label="Project issues">
    <div class="plan-actions issue-toolbar">
      <Button class="project-inline issue-new" aria-label="New issue" title={full() ? "Issue limit reached" : "New issue"}
        disabled={props.disabled || full()} onClick={() => create()}><Icon name="plus" />New issue</Button>
      <Button class="button icon-button issue-list-toggle" title="List" aria-label="List" aria-pressed={!board()}
        onClick={() => setBoard(false)}><Icon name="plan" /></Button>
      <Button class="button icon-button issue-board-toggle" title="Board" aria-label="Board" aria-pressed={board()}
        onClick={() => setBoard(true)}><Icon name="grid" /></Button>
    </div>
    <div class="issue-browser" ref={rows}>
      <Show when={milestone()}>{current =>
        <Button class="project-inline issue-filter" aria-label="Clear milestone filter" onClick={() => props.filterMilestone()}>
          <Icon name="milestone" /><span>{current().title}</span><Icon name="close" />
        </Button>
      }</Show>
      <Show when={board()} fallback={
        <div class="inventory-list issue-list">
          <For each={tree().roots} fallback={<p class="project-empty">{milestone() ? "No issues in this milestone" : "No issues yet"}</p>}>{id =>
            <>
              <Row id={id} />
              <Show when={!collapsed().has(id)}>
                <For each={tree().children.get(id)}>{child => <Row id={child} child />}</For>
              </Show>
            </>
          }</For>
        </div>
      }>
        <div class="issue-board" ref={el => queueMicrotask(() => { el.scrollLeft = boardScroll; })}
          onScroll={event => { boardScroll = event.currentTarget.scrollLeft; }}>
          <For each={issueStatuses}>{status =>
            <section class="issue-column" aria-label={status} data-status={status}>
              <div class="issue-column-heading">
                <IssueStatusIcon status={status} /><h3>{status}</h3>
                <Button class="button icon-button" title={`New issue in ${status}`} aria-label={`New issue in ${status}`}
                  disabled={props.disabled || full()} onClick={() => create(status)}><Icon name="plus" /></Button>
              </div>
              <For each={props.plan.issues.filter(item => item.status === status && tree().matching.has(item.id)).map(item => item.id)}>
                {id => <Row id={id} />}
              </For>
            </section>
          }</For>
        </div>
      </Show>
    </div>
    <Show keyed when={!creating() && props.issueId}>{id =>
      <IssueDetail planning={props} id={id} close={close} full={full()} addChild={parent => create("Todo", parent)} />
    }</Show>
    <Show keyed when={creating()}>{draft =>
      <IssueDetail planning={props} initial={draft} close={close} full={full()} addChild={parent => create("Todo", parent)} />
    }</Show>
  </section>;
}
