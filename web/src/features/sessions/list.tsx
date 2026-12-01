import { For, Show, createMemo, createSignal } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { InventoryRow } from "../../components/inventory.tsx";
import { view, setView, type SessionRow } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { groupSessionProjects, moveProjectId, moveSessionId, sessionIndicator } from "../../domain/model.ts";
import { favoriteKey, type FavoriteTarget } from "../../../../src/protocol/favorites.ts";
import { animateProjectFlip, animateSessionFlip, startProjectDrag, startSessionDrag } from "./project-reorder.ts";

export interface SessionActionsProps { actions: Pick<ApplicationActions, "selectSession" | "toggleFavorite"> }
export function SessionList(props: SessionActionsProps) {
  const groups = createMemo(() => groupSessionProjects(view.registry.sessions, view.projectOrder, view.sessionOrder, view.registry.sort));
  const groupIds = createMemo(() => [...groups().keys()]);
  const expanded = createMemo(() => new Set(view.expandedProjects));
  const [draggingId, setDraggingId] = createSignal<string | null>(null);
  const [draggingSessionId, setDraggingSessionId] = createSignal<string | null>(null);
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
    return group ? group.sessions.filter(item => Boolean(item.starred) === starred).map(item => item.id) : [];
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
    <ProjectGroup group={groups().get(id)!} collapsed={!view.registry.filtered && !expanded().has(id)} actions={props.actions}
      dragging={draggingId() === id}
      draggingSessionId={draggingSessionId}
      shouldSuppressClick={() => suppressClick}
      onPointerDown={event => beginPointerDrag(id, event)}
      onMove={direction => move(id, direction)}
      onSessionPointerDown={(sessionId, starred, event) => beginSessionDrag(id, sessionId, starred, event)}
      onMoveSession={(sessionId, starred, direction, container) => moveSession(id, sessionId, starred, direction, container)} />
  }</For>;
}

function StarButton(props: { target: FavoriteTarget; starred: boolean; label: string; actions: SessionActionsProps["actions"] }) {
  const busy = () => view.favoriteBusy.includes(favoriteKey(props.target));
  return <Button class="favorite-toggle" aria-label={`${props.starred ? "Unstar" : "Star"} ${props.label}`}
    data-session-id={props.target.kind === "session" ? props.target.sessionId : undefined}
    title={props.starred ? "Remove star" : "Star"} aria-pressed={props.starred} aria-busy={busy()} disabled={busy()}
    onClick={event => { event.stopPropagation(); void props.actions.toggleFavorite(props.target); }}>
    <Icon name="star" />
  </Button>;
}

type ProjectGroupData = ReturnType<typeof groupSessionProjects<SessionRow>> extends Map<string, infer Group> ? Group : never;
interface ProjectGroupProps extends SessionActionsProps {
  group: ProjectGroupData;
  collapsed: boolean;
  dragging: boolean;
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
  return <section class="project-group" data-project={props.group.path} data-machine-id={props.group.machineId}
    data-project-key={props.group.id} data-dragging={props.dragging || undefined}>
    <div class="project-heading inventory-row-shell" onPointerDown={props.onPointerDown}>
      <Button class="inventory-row project-toggle" data-full-path={props.group.fullPath} aria-expanded={!collapsed()} onClick={toggle}
        onKeyDown={event => {
          if (view.registry.sort !== "manual" || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
          event.preventDefault();
          props.onMove(event.key === "ArrowUp" ? -1 : 1);
          const trigger = event.currentTarget;
          queueMicrotask(() => { if (trigger.isConnected) trigger.focus({ preventScroll: true }); });
        }}>
        <span class="project-leading"><Icon name={collapsed() ? "folder" : "folder-open"} /><Icon name="chevron" /></span>
        <span class="project-identity"><span class="project-name" title={props.group.path}>{props.group.label}</span>
          <Show when={view.registry.multiMachine}><span class="project-machine" title={props.group.machine}>{props.group.machine}</span></Show>
        </span>
      </Button>
    </div>
    <div class="project-sessions" hidden={collapsed()}><For each={props.group.sessions}>{session =>
      <InventoryRow class="session-card" data-session-id={session.id} data-generation={session.generation}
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
        title={session.title} tooltip={session.title} leadingIndicator indicator={sessionIndicator(session)}
        data-starred={session.starred} data-state={session.statusTone}
        action={<StarButton target={{ kind: "session", sessionId: session.id }} starred={session.starred} label={`session ${session.title}`} actions={props.actions} />} />
    }</For></div>
  </section>;
}
