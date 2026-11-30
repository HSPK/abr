import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { Tabs } from "@kobalte/core/tabs";
import { view, setView } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Button, EmptyState, Icon } from "../../components/index.ts";
import { boardSections, type BoardLane } from "./model.ts";
import { boardGroupCollapsed, moveBoardCard, toggleBoardGroup, updateBoardCard, type BoardPreferences } from "./preferences.ts";
import { activeBoardTab, addBoardTab, removeBoardTab, boardTabPreferences } from "./tabs.ts";
import { BoardToolbar } from "./toolbar.tsx";
import { BoardPanel } from "./card.tsx";
import { BOARD_GAP, boardGrid, boardSectionColumns } from "./layout.ts";
import "./style.css";

export function BoardsPage(props: { actions: () => ApplicationActions }) {
  return <section id="boards-page" class="page-panel boards-page" role="tabpanel" aria-labelledby="boards-tab" hidden={view.page !== "boards"}>
    <Show when={view.signedIn && view.page === "boards"}><BoardWorkspace actions={props.actions} /></Show>
  </section>;
}

function BoardWorkspace(props: { actions: () => ApplicationActions }) {
  const workspace = () => view.boards.workspace;
  const active = () => activeBoardTab(workspace());
  const persist = () => document.dispatchEvent(new Event("abr:page-state"));
  const change = (patch: Partial<BoardPreferences>) => {
    setView("boards", "workspace", "tabs", tab => tab.id === workspace().activeId, "preferences", patch);
    persist();
  };
  return <Tabs class="board-workspace" value={workspace().activeId} onChange={id => {
    if (id === workspace().activeId) return;
    setView("boards", "workspace", "activeId", id); persist();
    document.getElementById("boards-page")?.scrollTo({ top: 0 });
  }}>
    <BoardToolbar preferences={active().preferences} workspace={workspace()} change={change}
      addTab={(id, type, name) => {
        const next = addBoardTab(workspace(), id, type, name);
        // Register the new trigger before asking the tab collection to select it.
        setView("boards", "workspace", "tabs", reconcile(next.tabs));
        setView("boards", "workspace", "activeId", next.activeId); persist();
      }}
      renameTab={(id, name) => { setView("boards", "workspace", "tabs", tab => tab.id === id, "name", name); persist(); }}
      removeTab={id => { setView("boards", "workspace", reconcile(removeBoardTab(workspace(), id))); persist(); }}
      reset={() => { setView("boards", "workspace", "tabs", tab => tab.id === workspace().activeId, "preferences", reconcile(boardTabPreferences(active().type))); persist(); }}
      collapse={value => change({ collapsed: value, cards: active().preferences.cards.map(([id, card]) => [id, { ...card, collapsed: value }]),
        ...(!value ? { projectsCollapsed: false, expandedProjects: [], collapsedGroups: [] } : {}) })} />
    <Show keyed when={workspace().activeId}>{id =>
      <Tabs.Content value={id} class="board-tab-content">
        <BoardContents actions={props.actions} preferences={() => active().preferences} change={change} />
      </Tabs.Content>
    }</Show>
  </Tabs>;
}

function BoardContents(props: { actions: () => ApplicationActions; preferences: () => BoardPreferences; change(patch: Partial<BoardPreferences>): void }) {
  let canvas!: HTMLDivElement;
  const [available, setAvailable] = createSignal(400);
  const [visible, setVisible] = createSignal(!document.hidden);
  const [announcement, setAnnouncement] = createSignal("");
  const [groups, setGroups] = createStore<ReturnType<typeof boardSections>>([]);
  const preferences = props.preferences;
  const cards = createMemo(() => new Map(preferences().cards));
  const grid = createMemo(() => boardGrid(available(), preferences().cardWidth));
  const collapsed = createMemo(() => new Set(preferences().collapsedGroups));
  const manual = () => preferences().sort === "manual" && view.boards.sessions.length <= 2048;
  let dragging: string | null = null;
  const change = props.change;
  const toggle = (id: string) => change({ collapsedGroups: toggleBoardGroup(preferences().collapsedGroups, id) });
  const groupCollapsed = (id: string) => boardGroupCollapsed(preferences(), id);
  const toggleGroup = (id: string) => {
    if (preferences().grouping !== "project" || !preferences().projectsCollapsed) { toggle(id); return; }
    change({ expandedProjects: toggleBoardGroup(preferences().expandedProjects, id),
      collapsedGroups: preferences().collapsedGroups.filter(key => key !== id) });
  };
  createEffect(() => setGroups(reconcile(boardSections(view.boards.sessions, preferences()), { key: "id" })));
  const lanes = createMemo(() => {
    const result = new Map<string, string>();
    for (const group of groups) for (const lane of group.lanes) for (const session of lane.sessions) result.set(session.id, lane.id);
    return result;
  });
  const sameLane = (source: string, target: string) => lanes().has(source) && lanes().get(source) === lanes().get(target);
  const canDrop = (target: string) => dragging && dragging !== target && manual() && sameLane(dragging, target);
  function reorder(source: string, target: string, after = false) {
    if (!manual() || !sameLane(source, target)) return;
    change({ order: moveBoardCard(preferences().order, view.boards.sessions.map(session => session.id), source, target, after) });
    setAnnouncement(`Moved ${view.boards.sessions.find(session => session.id === source)?.title ?? "session"} ${after ? "after" : "before"} ${view.boards.sessions.find(session => session.id === target)?.title ?? "session"}.`);
  }
  function move(lane: BoardLane, id: string, direction: -1 | 1) {
    const index = lane.sessions.findIndex(session => session.id === id);
    const target = lane.sessions[index + direction];
    if (target) reorder(id, target.id, direction === 1);
  }
  onMount(() => {
    const measure = () => { if (canvas.clientWidth) setAvailable(canvas.clientWidth); };
    const observer = new ResizeObserver(measure);
    observer.observe(canvas); measure();
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
    onCleanup(() => { observer.disconnect(); document.removeEventListener("visibilitychange", visibility); });
  });
  return <div class="board-contents" style={{ "--board-card-width": `${grid().cardWidth}px`, "--board-gap": `${BOARD_GAP}px` }}>
    <p class="visually-hidden" aria-live="polite" aria-atomic="true">{announcement()}</p>
    <Show when={preferences().sort === "manual" && !manual()}><p role="status">Manual ordering is available for boards with up to 2,048 sessions. Use name, updated or starred sorting.</p></Show>
    <div ref={canvas} class="board-sections" style={{ "--board-columns": grid().columns }}>
    <Show when={groups.length} fallback={<EmptyState message={view.boards.sessions.length ? "No sessions match these filters." : "No sessions registered. Connect a machine and load the abr extension."} />}>
      <For each={groups}>{group =>
        <section class="board-section" aria-label={group.machine ? `${group.machine} / ${group.label}` : group.label} data-project-id={group.id}
          data-collapsed={groupCollapsed(group.id)}
          style={{ "grid-column": `span ${boardSectionColumns(group, grid(), cards(), preferences().layout, groupCollapsed(group.id))}` }}>
          <header class="board-section-heading">
            <h2><Button class="board-group-toggle" aria-label={`Toggle group ${group.label}`} aria-expanded={!groupCollapsed(group.id)}
              title={group.path || group.label}
              onClick={() => toggleGroup(group.id)}><Icon name="chevron" /><span class="board-project-name">{group.label}</span>
              <span class="field-help">{group.count}</span></Button></h2>
            <Show when={group.machine}><span class="board-project-machine" title={group.machine}>{group.machine}</span></Show>
          </header>
          <Show when={!groupCollapsed(group.id)}><div class="board-lanes" data-layout={preferences().layout}>
            <For each={group.lanes}>{lane =>
              <section class="board-lane" aria-label={lane.label} data-state={lane.state ?? "all"}
                style={{ "--board-lane-width": `${Math.max(grid().cardWidth, ...lane.sessions.map(session => cards().get(session.id)?.width ?? 0))}px` }}
                data-collapsed={collapsed().has(lane.id)}>
                <Show when={lane.state}><h3><Button class="board-group-toggle" aria-label={`Toggle ${lane.label} group`}
                  aria-expanded={!collapsed().has(lane.id)} onClick={() => toggle(lane.id)}><Icon name="chevron" />
                  <span>{lane.label}</span><span class="field-help">{lane.sessions.length}</span></Button></h3></Show>
                <Show when={!collapsed().has(lane.id)}><div class="board-grid">
                  <For each={lane.sessions}>{(session, index) =>
                    <BoardPanel session={session} actions={props.actions} active={visible()}
                      card={cards().get(session.id) ?? {}} collapsed={cards().get(session.id)?.collapsed ?? preferences().collapsed}
                      height={preferences().cardHeight} width={grid().cardWidth} manual={manual()} first={index() === 0} last={index() === lane.sessions.length - 1}
                      change={patch => change({ cards: updateBoardCard(preferences().cards, session.id, patch) })}
                      move={direction => move(lane, session.id, direction)} beginDrag={event => {
                        if (!manual() || !event.dataTransfer) { event.preventDefault(); return; }
                        dragging = session.id; event.dataTransfer.effectAllowed = "move";
                        event.dataTransfer.setData("text/plain", session.id);
                      }} endDrag={() => { dragging = null; }} dragOver={event => {
                        if (canDrop(session.id)) { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = "move"; }
                      }} drop={event => {
                        if (!canDrop(session.id)) return;
                        event.preventDefault();
                        const rect = event.currentTarget instanceof HTMLElement ? event.currentTarget.getBoundingClientRect() : null;
                        reorder(dragging!, session.id, Boolean(rect && event.clientY > rect.top + rect.height / 2));
                        dragging = null;
                      }} />
                  }</For>
                  <Show when={!lane.sessions.length}><EmptyState layout="inline" message="No sessions" /></Show>
                </div></Show>
              </section>
            }</For>
          </div></Show>
        </section>
      }</For>
    </Show>
    </div>
  </div>;
}
