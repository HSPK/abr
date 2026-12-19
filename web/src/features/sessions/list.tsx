import { For, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import { Button, Icon } from "../../components/index.ts";
import { InventoryRow } from "../../components/inventory.tsx";
import { view, setView } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { moveProjectId, moveSessionId, sessionIndicator, SESSION_PAGE_SIZE } from "../../domain/model.ts";
import { favoriteKey, type FavoriteTarget } from "../../../../src/protocol/favorites.ts";
import { animateProjectFlip, animateSessionFlip, startProjectDrag, startSessionDrag } from "./project-reorder.ts";
import { sidebarProjects } from "./sidebar-projects.ts";

export interface SessionActionsProps { actions: Pick<ApplicationActions, "selectSession" | "toggleFavorite"> }
interface SessionListProps extends SessionActionsProps { selectCreation(id: string): void }

function sessionPulses(viewport: HTMLElement) {
  const visible = new Set<Element>();
  let expanded = false, timer = 0, resumeAt = 0;
  const visibility = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!target.isConnected || target.getAttribute("data-state") !== "active") continue;
      if (isIntersecting) visible.add(target);
      else visible.delete(target);
      if (expanded && !timer) target.toggleAttribute("data-pulse", isIntersecting);
    }
  }, { root: viewport });
  function update() {
    for (const row of visible) row.toggleAttribute("data-pulse", expanded && !timer);
  }
  function settle() {
    const remaining = Math.ceil(resumeAt - performance.now());
    timer = remaining > 0 ? window.setTimeout(settle, remaining) : 0;
    if (!timer) update();
  }
  function suspend(ms: number) {
    resumeAt = Math.max(resumeAt, performance.now() + ms);
    if (!timer) {
      timer = window.setTimeout(settle, ms);
      update();
    }
  }
  // Scroll and slide the static dots without promoting new pulse layers every frame.
  const scroll = () => suspend(100);
  viewport.addEventListener("scroll", scroll, { passive: true });
  createEffect(() => {
    expanded = view.sidebarExpanded && view.page === "sessions" && view.signedIn;
    if (expanded && (view.compact || view.sidebarCollapsed)) suspend(200);
    else update();
  });
  onCleanup(() => {
    viewport.removeEventListener("scroll", scroll);
    clearTimeout(timer);
    visibility.disconnect();
  });
  return (row: HTMLButtonElement, working: () => boolean) => createEffect(() => {
    if (!working()) return;
    visibility.observe(row);
    onCleanup(() => {
      visibility.unobserve(row);
      visible.delete(row);
      row.removeAttribute("data-pulse");
    });
  });
}

function projectVisibility(viewport: HTMLElement) {
  // For a single page, revealing groups during a fling costs more than keeping them painted.
  const defer = createMemo(() => view.registry.sessions.length > SESSION_PAGE_SIZE);
  // Keep the drawer's own viewport ready even when it is translated offscreen.
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.target.hasAttribute("data-deferred")) entry.target.toggleAttribute("data-nearby", entry.isIntersecting);
    }
  }, { root: viewport, rootMargin: "120px 0px" });
  onCleanup(() => observer.disconnect());
  return (group: HTMLElement) => createEffect(() => {
    if (!defer()) return;
    group.setAttribute("data-deferred", "");
    observer.observe(group);
    onCleanup(() => {
      observer.unobserve(group);
      group.removeAttribute("data-deferred");
      group.removeAttribute("data-nearby");
    });
  });
}

export function SessionList(props: SessionListProps & { viewport: HTMLElement }) {
  const groups = createMemo(sidebarProjects);
  const groupIds = createMemo(() => [...groups().keys()]);
  const expanded = createMemo(() => new Set(view.expandedProjects));
  const [draggingId, setDraggingId] = createSignal<string | null>(null);
  const [draggingSessionId, setDraggingSessionId] = createSignal<string | null>(null);
  const watchRow = sessionPulses(props.viewport);
  const watchProject = projectVisibility(props.viewport);
  let suppressClick = false;

  function persistOrder() {
    document.dispatchEvent(new Event("abr:page-state"));
  }
  function suppressNextClick() {
    suppressClick = true;
    window.setTimeout(() => { suppressClick = false; }, 0);
  }
  function sessionBucketIds(projectId: string, starred: boolean) {
    const group = groups().get(projectId);
    return group ? group.sessions.filter(item => "generation" in item && item.starred === starred).map(item => item.id) : [];
  }
  function move(id: string, direction: -1 | 1) {
    const next = moveProjectId(groupIds(), view.projectOrder, id, direction);
    animateProjectFlip(document.getElementById("session-list"), () => setView("projectOrder", next));
    persistOrder();
  }
  function moveSession(projectId: string, sessionId: string, starred: boolean, direction: -1 | 1, container: HTMLElement | null) {
    const bucket = sessionBucketIds(projectId, starred);
    const next = moveSessionId(bucket, view.sessionOrder, sessionId, direction);
    animateSessionFlip(container, () => setView("sessionOrder", next));
    persistOrder();
  }
  function beginPointerDrag(id: string, event: PointerEvent) {
    if (view.registry.sort !== "manual") return;
    const list = document.getElementById("session-list");
    if (!list) return;
    startProjectDrag({
      event, id, list,
      getVisibleIds: groupIds,
      getSavedOrder: () => view.projectOrder,
      onOrderChange: next => setView("projectOrder", next),
      onComplete: changed => { if (changed) persistOrder(); },
      onDraggingChange: setDraggingId,
      onSuppressClick: suppressNextClick,
    });
  }
  function beginSessionDrag(projectId: string, sessionId: string, starred: boolean, event: PointerEvent) {
    if (view.registry.sort !== "manual") return;
    const container = (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>(".project-sessions");
    if (!container) return;
    startSessionDrag({
      event, id: sessionId, container,
      getBucketIds: () => sessionBucketIds(projectId, starred),
      getSavedOrder: () => view.sessionOrder,
      onOrderChange: next => setView("sessionOrder", next),
      onComplete: changed => { if (changed) persistOrder(); },
      onDraggingChange: setDraggingSessionId,
      onSuppressClick: suppressNextClick,
    });
  }

  return <For each={groupIds()}>{id =>
    <ProjectGroup group={groups().get(id)!} collapsed={!view.registry.filtered && !expanded().has(id)} actions={props.actions} selectCreation={props.selectCreation}
      dragging={draggingId() === id} watchRow={watchRow} watchProject={watchProject}
      draggingSessionId={draggingSessionId}
      shouldSuppressClick={() => suppressClick}
      onPointerDown={event => beginPointerDrag(id, event)}
      onMove={direction => move(id, direction)}
      onSessionPointerDown={(sessionId, starred, event) => beginSessionDrag(id, sessionId, starred, event)}
      onMoveSession={(sessionId, starred, direction, container) => moveSession(id, sessionId, starred, direction, container)} />
  }</For>;
}

function StarButton(props: { target: FavoriteTarget; label: string; actions: SessionActionsProps["actions"] }) {
  const busy = () => view.favoriteBusy.includes(favoriteKey(props.target));
  return <Button class="favorite-toggle" aria-label={`Unstar ${props.label}`}
    data-session-id={props.target.kind === "session" ? props.target.sessionId : undefined}
    aria-pressed="true" aria-busy={busy()} disabled={busy()}
    onClick={event => { event.stopPropagation(); void props.actions.toggleFavorite(props.target); }}>
    <Icon name="star" />
  </Button>;
}

type ProjectGroupData = ReturnType<typeof sidebarProjects> extends Map<string, infer Group> ? Group : never;
interface ProjectGroupProps extends SessionListProps {
  group: ProjectGroupData;
  collapsed: boolean;
  dragging: boolean;
  watchRow: ReturnType<typeof sessionPulses>;
  watchProject: (group: HTMLElement) => void;
  draggingSessionId: () => string | null;
  shouldSuppressClick: () => boolean;
  onPointerDown: (event: PointerEvent) => void;
  onMove: (direction: -1 | 1) => void;
  onSessionPointerDown: (sessionId: string, starred: boolean, event: PointerEvent) => void;
  onMoveSession: (sessionId: string, starred: boolean, direction: -1 | 1, container: HTMLElement | null) => void;
}
function ProjectGroup(props: ProjectGroupProps) {
  const collapsed = createMemo(() => props.collapsed);
  const toggle = () => {
    if (props.shouldSuppressClick() || view.registry.filtered) return;
    setView("expandedProjects", collapsed()
      ? [...view.expandedProjects, props.group.id].slice(-1000) : view.expandedProjects.filter(id => id !== props.group.id));
    document.dispatchEvent(new Event("abr:page-state"));
  };
  return <section ref={props.watchProject} class="project-group" data-project={props.group.path} data-machine-id={props.group.machineId}
    style={{ "--project-rows": collapsed() ? 0 : props.group.sessions.length }}
    data-project-key={props.group.id} data-dragging={props.dragging || undefined}>
    <div class="project-heading inventory-row-shell" onPointerDown={props.onPointerDown}>
      <Button class="inventory-row project-toggle" aria-expanded={!collapsed()} onClick={toggle}
        onKeyDown={event => {
          if (view.registry.sort !== "manual" || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
          event.preventDefault();
          props.onMove(event.key === "ArrowUp" ? -1 : 1);
          const trigger = event.currentTarget;
          queueMicrotask(() => { if (trigger.isConnected) trigger.focus({ preventScroll: true }); });
        }}>
        <span class="project-leading" data-folder-color={view.projectColors[props.group.id]?.color ?? "default"}><Icon name={collapsed() ? "folder" : "folder-open"} /><Icon name="chevron" /></span>
        <span class="project-name" ref={el => textHint(el, () => props.group.path)}>{props.group.label}</span>
      </Button>
    </div>
    <div class="project-sessions" hidden={collapsed()} data-long-list={props.group.sessions.length >= 50 || undefined}><For each={props.group.sessions}>{session => !("generation" in session) ?
      <InventoryRow class="session-card" data-creating-id={session.id} title="New session"
        tooltip={session.cwd} leadingIndicator indicator={{ state: "creating", label: "Creating" }} selected={view.activeCreation === session.id}
        onClick={() => props.selectCreation(session.id)} /> :
      <InventoryRow ref={row => props.watchRow(row, () => session.statusTone === "active")} class="session-card" data-session-id={session.id} data-generation={session.generation}
        data-draft-state={session.draftState} selected={session.selected}
        onClick={() => { if (!props.shouldSuppressClick()) props.actions.selectSession(session.id); }}
        onKeyDown={event => {
          if (view.registry.sort !== "manual" || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
          event.preventDefault();
          const trigger = event.currentTarget;
          props.onMoveSession(session.id, Boolean(session.starred), event.key === "ArrowUp" ? -1 : 1, trigger.closest<HTMLElement>(".project-sessions"));
          queueMicrotask(() => { if (trigger.isConnected) trigger.focus({ preventScroll: true }); });
        }}
        shellProps={{
          "data-session-key": session.id,
          "data-dragging": props.draggingSessionId() === session.id || undefined,
          onPointerDown: event => props.onSessionPointerDown(session.id, Boolean(session.starred), event),
        }}
        title={session.title} leadingIndicator indicator={sessionIndicator(session)}
        data-starred={session.starred} data-state={session.statusTone}
        action={session.starred && <StarButton target={{ kind: "session", sessionId: session.id }} label={`session ${session.title}`} actions={props.actions} />} />
    }</For></div>
  </section>;
}
