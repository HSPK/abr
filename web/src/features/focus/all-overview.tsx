import { For, Show, createMemo, createSignal } from "solid-js";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import type { FocusStatus, FocusTask } from "../../../../src/protocol/focus-protocol.ts";
import { Icon } from "../../components/icon.tsx";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import type { FocusData } from "./document.ts";
import { Collaboration } from "./collaboration.tsx";
import { compareFocusSessions, SessionChip, SessionMention, useSessionIndex } from "./sessions.tsx";
import { FOCUS_STATUS_LABEL, isTerminalStatus, StatusPill } from "./status.tsx";
import { WorkItemList } from "./work-items.tsx";

type OverviewFilter = "all" | "active" | FocusStatus;
const filterOptions: Array<{ value: OverviewFilter; label: string }> = [
  { value: "all", label: "All tasks" },
  { value: "active", label: "Active" },
  { value: "doing", label: FOCUS_STATUS_LABEL.doing },
  { value: "planning", label: FOCUS_STATUS_LABEL.planning },
  { value: "decision", label: FOCUS_STATUS_LABEL.decision },
  { value: "blocked", label: FOCUS_STATUS_LABEL.blocked },
  { value: "todo", label: FOCUS_STATUS_LABEL.todo },
  { value: "done", label: FOCUS_STATUS_LABEL.done },
  { value: "paused", label: FOCUS_STATUS_LABEL.paused },
];

const statusRank: Record<FocusStatus, number> = {
  decision: 0, blocked: 1, doing: 2, planning: 3, todo: 4, paused: 5, done: 6,
};

export function AllOverview(props: {
  data: FocusData;
  canSync: boolean;
  unassigned: Array<{ id: string; title: string }>;
  selectTask(id: string): void;
  openTaskSession(taskId: string, sessionId: string): void;
  openSession(sessionId: string): void;
  assignSession(sessionId: string): void;
  createTask(): void;
  configureCoordinator(): void;
  sync(): void;
}) {
  const sessions = useSessionIndex();
  const [filter, setFilter] = createSignal<OverviewFilter>("all");
  const [showCompleted, setShowCompleted] = createSignal(false);
  const doc = () => props.data.doc();

  const summary = createMemo(() => {
    const tasks = doc().tasks;
    let doing = 0, planning = 0, blocked = 0, done = 0;
    for (const t of tasks) {
      if (t.status === "doing") doing++;
      else if (t.status === "planning") planning++;
      else if (t.status === "blocked" || t.status === "decision") blocked++;
      else if (t.status === "done") done++;
    }
    return { total: tasks.length, doing, planning, blocked, done };
  });

  const ordered = createMemo(() => {
    const tasks = [...doc().tasks].sort((a, b) =>
      statusRank[a.status] - statusRank[b.status] || a.order - b.order || a.title.localeCompare(b.title)
    );
    const byId = new Map(tasks.map(t => [t.id, t]));
    const f = filter();
    const matches = (t: FocusTask) => {
      if (f === "all") return true;
      if (f === "active") return !isTerminalStatus(t.status) || t.items.some(i => !isTerminalStatus(i.status));
      return t.status === f || t.items.some(i => i.status === f);
    };
    const activeIds: string[] = [];
    const completedIds: string[] = [];
    for (const t of tasks) {
      if (!matches(t)) continue;
      if (f === "all" && isTerminalStatus(t.status)) completedIds.push(t.id);
      else activeIds.push(t.id);
    }
    return { byId, activeIds, completedIds };
  });

  const linksByTask = createMemo(() => {
    const live = sessions();
    const map = new Map<string, string[]>();
    for (const l of doc().links) {
      if (!live.has(l.sessionId)) continue;
      if (!map.has(l.taskId)) map.set(l.taskId, []);
      const list = map.get(l.taskId)!;
      if (!list.includes(l.sessionId)) list.push(l.sessionId);
    }
    for (const list of map.values()) {
      list.sort((a, b) => compareFocusSessions(live.get(a), live.get(b), a, b));
    }
    return map;
  });

  function updateTaskStatus(taskId: string, status: FocusStatus) {
    void props.data.commit([{ type: "update_task", taskId, patch: { status } }], doc().revision);
  }

  function renderTaskBlock(id: string) {
    const task = () => ordered().byId.get(id);
    const taskSessions = () => linksByTask().get(id) ?? [];
    const primarySession = () => taskSessions()[0];
    const extraSessionCount = () => Math.max(0, taskSessions().length - 1);
    const doneItems = () => (task()?.items ?? []).filter(i => i.status === "done").length;

    return <Show when={task()}>{current =>
      <article class="focus-doc-task" data-status={current().status}>
        <header class="focus-doc-task-head">
          <StatusPill
            status={current().status}
            compact
            disabled={props.data.writing() || !props.data.loaded()}
            ariaLabel={`Status for ${current().title}`}
            onChange={status => updateTaskStatus(id, status)}
          />
          <div class="focus-doc-task-identity">
            <button type="button" class="focus-doc-task-title" data-done={current().status === "done" || undefined} onClick={() => props.selectTask(id)}>
              <span>{current().title}</span>
            </button>
            <Show when={primarySession()}>{sid =>
              <div class="focus-doc-task-sessions">
                <SessionMention sessionId={sid()} showDot onClick={() => props.openTaskSession(id, sid())} />
                <Show when={extraSessionCount() > 0}>
                  <button type="button" class="focus-doc-session-more"
                    title={`${taskSessions().length} linked sessions`}
                    onClick={() => props.selectTask(id)}>
                    +{extraSessionCount()}
                  </button>
                </Show>
              </div>
            }</Show>
          </div>
          <Show when={current().items.length > 0}>
            <span class="focus-doc-task-progress">{doneItems()}/{current().items.length}</span>
          </Show>
        </header>

        <Show when={current().items.length > 0 || current().progressNote.trim()}>
          <div class="focus-doc-task-branch">
            <Show when={current().items.length === 0 && current().progressNote.trim()}>
              <p class="focus-doc-task-summary" title={current().progressNote.trim()}>
                {current().progressNote.trim()}
              </p>
            </Show>

            <Show when={current().items.length > 0}>
              <WorkItemList
                task={current()}
                data={props.data}
                compact
                hideNotes
                hideAdd
                collapseDone={filter() !== "done"}
                omitSessionId={taskSessions().length <= 1 ? primarySession() : undefined}
                openSession={sid => props.openTaskSession(id, sid)}
              />
            </Show>
          </div>
        </Show>
      </article>
    }</Show>;
  }

  const filterLabel = () => filterOptions.find(o => o.value === filter())?.label ?? "All tasks";

  return <section id="focus-all-overview" class="focus-detail-panel" aria-label="Focus overview">
    <header class="panel-header focus-detail-heading">
      <div class="focus-detail-identity">
        <h1>Overview</h1>
        <Show when={summary().total > 0}>
          <span class="focus-all-stats">
            <Show when={summary().doing > 0}><span>{summary().doing} doing</span></Show>
            <Show when={summary().planning > 0}><span>{summary().planning} plan</span></Show>
            <Show when={summary().blocked > 0}><span>{summary().blocked} attention</span></Show>
            <Show when={summary().done > 0}><span>{summary().done} done</span></Show>
          </span>
        </Show>
      </div>
      <div class="focus-detail-actions">
        <DropdownMenu modal={false} placement="bottom-end" gutter={4} fitViewport overflowPadding={8}>
          <DropdownMenu.Trigger class="button compact focus-ghost-btn" aria-label="Filter overview tasks" data-active={filter() !== "all"}>
            <Icon name="filter-lines" /><span>{filterLabel()}</span>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content class="context-menu" aria-label="Overview status filter" ref={stabilizeMenuPointer}>
              <DropdownMenu.RadioGroup value={filter()} onChange={v => setFilter(v as OverviewFilter)}>
                <For each={filterOptions}>{opt =>
                  <DropdownMenu.RadioItem value={opt.value} class="context-item">
                    <span>{opt.label}</span>
                    <DropdownMenu.ItemIndicator><Icon name="check" /></DropdownMenu.ItemIndicator>
                  </DropdownMenu.RadioItem>
                }</For>
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu>
        <Show when={props.canSync}>
          <button type="button" class="button icon-button focus-strip-icon" aria-label="Sync Focus" title="Sync Focus now"
            aria-busy={doc().coordinator.syncing} disabled={doc().coordinator.syncing || props.data.writing() || !props.data.loaded()}
            onClick={props.sync}>
            <Icon name="refresh" />
          </button>
        </Show>
        <button type="button" class="button compact focus-ghost-btn" disabled={!props.data.loaded()} onClick={props.createTask}>
          <Icon name="plus" /><span>Add task</span>
        </button>
      </div>
    </header>

    <div class="focus-detail-scroll">
      <div class="focus-detail-body">
        <div class="focus-all-doc">
          <Collaboration taskId="" data={props.data} open={props.openSession} section="decisions" hideComposer />

          <Show when={doc().tasks.length > 0} fallback={
            <Show when={props.data.loaded()}>
              <div class="focus-all-empty">
                <h2>Task Overview</h2>
                <p>Track high-level tasks across sessions as a living document. Add tasks manually or bind a Focus Coordinator to automatically extract and update progress from conversations.</p>
                <div class="focus-actions">
                  <button type="button" class="button primary compact" onClick={props.createTask}>
                    <Icon name="plus" /><span>Create first task</span>
                  </button>
                  <button type="button" class="button secondary compact" onClick={props.configureCoordinator}>
                    Configure Coordinator
                  </button>
                </div>
              </div>
            </Show>
          }>
            <Show when={ordered().activeIds.length > 0 || ordered().completedIds.length > 0} fallback={
              <div class="focus-all-empty">
                <p>No tasks match "{filterLabel()}".</p>
                <button type="button" class="button secondary compact" onClick={() => setFilter("all")}>Show all tasks</button>
              </div>
            }>
              <div class="focus-doc-task-list">
                <For each={ordered().activeIds}>{id => renderTaskBlock(id)}</For>
              </div>

              <Show when={ordered().completedIds.length > 0}>
                <section class="focus-doc-completed">
                  <button type="button" class="focus-doc-completed-toggle"
                    aria-expanded={showCompleted()}
                    onClick={() => setShowCompleted(v => !v)}>
                    <span class="focus-toggle-chevron" data-expanded={showCompleted()} aria-hidden="true"><Icon name="chevron" /></span>
                    <span>Completed &amp; Paused · {ordered().completedIds.length}</span>
                  </button>
                  <Show when={showCompleted()}>
                    <div class="focus-doc-task-list">
                      <For each={ordered().completedIds}>{id => renderTaskBlock(id)}</For>
                    </div>
                  </Show>
                </section>
              </Show>
            </Show>
          </Show>

          <Show when={props.unassigned.length > 0}>
            <section class="focus-assigned-panel">
              <header class="focus-assigned-header">
                <span class="focus-assigned-label">Unassigned active sessions · {props.unassigned.length}</span>
              </header>
              <div class="focus-assigned-list">
                <For each={props.unassigned}>{s =>
                  <div class="focus-assigned-row">
                    <SessionChip sessionId={s.id} open={() => props.openSession(s.id)} />
                    <button type="button" class="button compact focus-ghost-btn" onClick={() => props.assignSession(s.id)}>
                      <Icon name="plus" /><span>Assign</span>
                    </button>
                  </div>
                }</For>
              </div>
            </section>
          </Show>
        </div>
      </div>
    </div>
  </section>;
}
