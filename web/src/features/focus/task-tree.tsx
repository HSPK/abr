import { For, Show, createMemo, createSignal } from "solid-js";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import type { FocusDoc, FocusSessionLink, FocusTask } from "../../../../src/protocol/focus-protocol.ts";
import { view } from "../../app/state.ts";
import { Button } from "../../components/index.ts";
import { Icon } from "../../components/icon.tsx";
import { InventoryToolbar } from "../../components/inventory.tsx";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { SessionChip, useSessionIndex } from "./sessions.tsx";
import { FOCUS_STATUS_LABEL, isTerminalStatus } from "./status.tsx";

const filters = ["all", "doing", "planning", "blocked", "decision", "pending", "done", "todo", "paused"] as const;
const filterTitle = (f: string) =>
  f === "all" ? "All" : f === "pending" ? "Pending proposals" : FOCUS_STATUS_LABEL[f as keyof typeof FOCUS_STATUS_LABEL] ?? (f[0]!.toUpperCase() + f.slice(1));

type UnassignedSession = (typeof view.spaces.sessions)[number];

export function TaskTree(props: {
  doc: FocusDoc;
  loaded: boolean;
  writing: boolean;
  error: string;
  selectedTaskId: string;
  coordinatorTone: string;
  coordinatorLabel: string;
  canSync: boolean;
  pendingCount: number;
  unassigned: UnassignedSession[];
  selectTask(id: string): void;
  openSession(id: string): void;
  assignSession(id: string): void;
  create(): void;
  configure(): void;
  sync(): void;
  settings(): void;
  openDecisions(): void;
  refresh(): void;
  togglePin(): void;
}) {
  const sessionIndex = useSessionIndex();
  const [q, search] = createSignal("");
  const [filter, setFilter] = createSignal("all");
  const [unassignedOpen, setUnassignedOpen] = createSignal(false);
  const isFiltered = () => Boolean(q().trim() || filter() !== "all");

  const tree = createMemo(() => {
    const live = sessionIndex();
    const tasks = [...props.doc.tasks].sort((a, b) =>
      Number(isTerminalStatus(a.status)) - Number(isTerminalStatus(b.status)) ||
      a.order - b.order || a.title.localeCompare(b.title)
    );
    const byTask = new Map<string, FocusSessionLink[]>();
    for (const link of props.doc.links) {
      if (!live.has(link.sessionId)) continue;
      if (!byTask.has(link.taskId)) byTask.set(link.taskId, []);
      byTask.get(link.taskId)!.push(link);
    }
    const pending = new Set(props.doc.proposals.flatMap(p => p.state === "pending" && p.taskId ? [p.taskId] : []));
    const needle = q().trim().toLowerCase();
    type Row = { task: FocusTask; count: string; working: boolean; pending: boolean; terminal: boolean };
    const ids: string[] = [];
    const byId = new Map<string, Row>();
    for (const t of tasks) {
      const direct = byTask.get(t.id) ?? [];
      const linkText = direct.map(l => live.get(l.sessionId)?.title ?? "").join(" ");
      if (!`${t.title} ${t.nextStep} ${t.progressNote} ${linkText}`.toLowerCase().includes(needle) ||
        filter() !== "all" && !(filter() === "pending" ? pending.has(t.id) : filter() === t.status)) continue;
      ids.push(t.id);
      byId.set(t.id, {
        task: t,
        count: direct.length ? `${direct.length}` : "",
        working: direct.some(l => live.get(l.sessionId)?.statusTone === "active"),
        pending: pending.has(t.id),
        terminal: isTerminalStatus(t.status),
      });
    }
    return { ids, byId };
  });

  return <>
    <InventoryToolbar searchId="focus-search" label="Search tasks" icon={<Icon name="search" />}
      value={q()} onInput={e => search(e.currentTarget.value)}>
      <DropdownMenu modal={false} placement="bottom-end" gutter={4} fitViewport overflowPadding={8}>
        <DropdownMenu.Trigger class="button icon-button" aria-label="Filter tasks" title="Filter tasks" data-active={filter() !== "all"}>
          <Icon name="filter-lines" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content class="context-menu" aria-label="Task filters" ref={stabilizeMenuPointer}>
            <DropdownMenu.RadioGroup value={filter()} onChange={setFilter}>
              <For each={filters}>{f =>
                <DropdownMenu.RadioItem value={f} class="context-item">
                  <span>{filterTitle(f)}</span>
                  <DropdownMenu.ItemIndicator><Icon name="check" /></DropdownMenu.ItemIndicator>
                </DropdownMenu.RadioItem>
              }</For>
            </DropdownMenu.RadioGroup>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
      <button type="button" class="button icon-button" aria-label="New task" title="New task" disabled={!props.loaded} onClick={props.create}>
        <Icon name="plus" />
      </button>
      <Button class="button icon-button pin-button" hidden={view.compact}
        aria-label={view.sidebarCollapsed ? "Pin tasks" : "Unpin tasks"}
        aria-pressed={!view.sidebarCollapsed} onClick={props.togglePin}>
        <Icon name="pin" />
      </Button>
    </InventoryToolbar>

    <Show when={props.error}>
      <div class="focus-sidebar-alert" role="alert">
        <span>{props.error}</span>
        <button type="button" class="button compact secondary" onClick={props.refresh}>Reload</button>
      </div>
    </Show>

    <Show when={props.pendingCount > 0}>
      <button type="button" class="focus-pending-strip" onClick={props.openDecisions}>
        <span class="focus-dot" data-tone="decision" />
        <span>{props.pendingCount} pending {props.pendingCount === 1 ? "decision" : "decisions"}</span>
      </button>
    </Show>

    <Show when={filter() !== "all"}>
      <div class="focus-filter-chip">
        <button type="button" class="button active-filter-chip" aria-label="Clear task filter" onClick={() => setFilter("all")}>
          <span>{filterTitle(filter())}</span>
          <Icon name="close" />
        </button>
      </div>
    </Show>

    <div class="focus-tree-list registry-scroll">
      <div class="focus-branch focus-overview-nav-branch" style={{ "--depth": 0 }}>
        <div class="focus-row focus-overview-nav" data-selected={(!props.selectedTaskId && view.focusTab === "overview") || undefined}>
          <button type="button" id="focus-nav-overview" class="focus-task"
            aria-pressed={!props.selectedTaskId && view.focusTab === "overview"}
            onClick={() => props.selectTask("")}>
            <Icon name="focus" />
            <span class="focus-row-label">Overview</span>
            <Show when={props.doc.tasks.length > 0}>
              <small class="focus-task-count">{props.doc.tasks.length}</small>
            </Show>
          </button>
        </div>
      </div>

      <For each={tree().ids} fallback={
        <Show when={props.loaded}>
          <div class="focus-tree-empty">
            <span>{isFiltered() ? "No matching tasks." : "No tasks yet."}</span>
            <Show when={isFiltered()}>
              <button type="button" class="button compact secondary" onClick={() => { search(""); setFilter("all"); }}>
                Clear
              </button>
            </Show>
          </div>
        </Show>
      }>{id => {
        const row = () => tree().byId.get(id);
        return <Show when={row()}>{r =>
          <div class="focus-branch" style={{ "--depth": 0 }}>
            <div class="focus-row" data-selected={props.selectedTaskId === id || undefined}>
              <button type="button" class="focus-task" aria-label={r().task.title}
                title={[r().task.title, r().task.progressNote, r().task.nextStep].filter(Boolean).join("\n")}
                aria-pressed={props.selectedTaskId === id}
                onClick={() => props.selectTask(id)}>
                <span class="focus-row-label" classList={{ "focus-muted-label": r().terminal }}>{r().task.title}</span>
                <Show when={r().working || r().pending}>
                  <span class="focus-task-signals" data-has-count={Boolean(r().count) || undefined}>
                    <Show when={r().working}><span class="session-indicator" role="img" aria-label="Working" title="Session working" data-state="working" /></Show>
                    <Show when={r().pending}><span class="focus-dot" data-tone="decision" title="Pending decision" /></Show>
                  </span>
                </Show>
                <Show when={r().count}><small class="focus-task-count">{r().count}</small></Show>
              </button>
            </div>
          </div>
        }</Show>;
      }}</For>

      <Show when={props.unassigned.length > 0}>
        <div class="focus-branch focus-unassigned-branch" style={{ "--depth": 0 }}>
          <div class="focus-row" data-expandable="true">
            <button type="button" class="focus-dot-toggle"
              data-expanded={unassignedOpen()}
              aria-label={`${unassignedOpen() ? "Collapse" : "Expand"} Unassigned sessions`}
              aria-expanded={unassignedOpen()}
              onClick={() => setUnassignedOpen(v => !v)}>
              <span class="focus-toggle-chevron" aria-hidden="true"><Icon name="chevron" /></span>
            </button>
            <button type="button" class="focus-task" onClick={() => setUnassignedOpen(v => !v)}>
              <span class="focus-row-label focus-muted-label">Unassigned</span>
              <small class="focus-task-count">{props.unassigned.length}</small>
            </button>
          </div>
          <Show when={unassignedOpen()}>
            <div class="focus-branch-links">
              <For each={props.unassigned}>{s =>
                <div class="focus-unassigned-item">
                  <SessionChip sessionId={s.id} compact selected={!props.selectedTaskId && view.selectedId === s.id} open={() => props.openSession(s.id)} />
                  <button type="button" class="focus-task-assign" aria-label={`Assign ${s.title}`} title="Assign to task"
                    onClick={() => props.assignSession(s.id)}>
                    <Icon name="plus" />
                  </button>
                </div>
              }</For>
            </div>
          </Show>
        </div>
      </Show>
    </div>

    <div class="focus-status-strip">
      <button type="button" class="focus-coord-strip" aria-label="Focus Coordinator" title="Focus Coordinator"
        disabled={!props.loaded} onClick={props.configure}>
        <span class="focus-dot" data-tone={props.coordinatorTone} />
        <span class="focus-coord-label">{props.coordinatorLabel}</span>
      </button>
      <div class="focus-strip-actions">
        <Show when={props.canSync}>
          <button type="button" class="button icon-button focus-strip-icon" aria-label="Sync Focus now" title="Sync Focus now"
            aria-busy={props.doc.coordinator.syncing} disabled={props.doc.coordinator.syncing || props.writing || !props.loaded}
            onClick={props.sync}>
            <Icon name="refresh" />
          </button>
        </Show>
        <button type="button" class="button icon-button focus-strip-icon" aria-label="Focus settings" title="Preferences & Memory"
          disabled={!props.loaded} onClick={props.settings}>
          <Icon name="settings" />
        </button>
      </div>
    </div>
  </>;
}
