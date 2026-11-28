import { For, Show, children, createEffect, createMemo, type JSX } from "solid-js";
import { Dialog } from "@kobalte/core/dialog";
import { Button } from "@kobalte/core/button";
import { view, setView, closeDialog, openDialog, type SessionRow } from "../app/state.ts";
import { groupSessionProjects, sessionIndicator } from "../domain/model.ts";
import type { ApplicationActions } from "../app/contracts.ts";
import { InventoryRow } from "./inventory.tsx";
import { favoriteKey, type FavoriteTarget } from "../../../src/favorites.ts";

export { Button };

export function BrandMark() {
  return <span class="brand-mark" aria-hidden="true" />;
}

const paths: Record<string, string> = {
  menu: "M4 6h16M4 12h16M4 18h16",
  sidebar: "M4 4h16v16H4zM10 4v16",
  "panel-right": "M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm10 0v16",
  edit: "m14 5 5 5M4 20l5-1L20 8l-4-4L5 15l-1 5Z",
  tag: "M3 3h8l10 10-8 8L3 11V3Zm4 4h.01",
  mail: "M3 5h18v14H3V5Zm0 1 9 7 9-7",
  "mail-open": "m3 9 9-6 9 6v12H3V9Zm0 0 9 6 9-6M3 21l6-7m12 7-6-7",
  clock: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
  agents: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M15 3.13a4 4 0 0 1 0 7.75M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  pin: "M9 3h6m-5 0v6l-4 4v2h12v-2l-4-4V3m-2 12v7",
  star: "m12 3 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3L2.9 9.6l6.3-.9L12 3Z",
  working: "M12 3a9 9 0 1 1-9 9M12 7v5l3 2",
  offline: "m4 4 16 16M8 3.9a9 9 0 0 1 12.1 12.1M16 20.1A9 9 0 0 1 3.9 8",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  ellipsis: "M6 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  logout: "M10 5H5v14h5m5-12 5 5-5 5m-6-5h11",
  settings: "M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1zM16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  machines: "M3 3h18v14H3zM7 21h10m-5-4v4",
  notifications: "M4 17h16l-2-4V9a6 6 0 0 0-12 0v4l-2 4Zm6 4h4",
  terminal: "m5 7 5 5-5 5m8 0h6",
  plug: "M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v5",
  code: "m8 5-6 7 6 7m8-14 6 7-6 7M14 3l-4 18",
  memory: "M8 3h8v4h4v10h-4v4H8v-4H4V7h4V3Zm1 6h6v6H9V9Z",
  skills: "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z",
  folder: "M3 5h6l2 2h10v13H3V5Z",
  home: "m3 11 9-8 9 8M5 10v11h5v-7h4v7h5V10",
  forward: "m10 6 6 6-6 6",
  file: "M5 3h9l5 5v13H5V3Zm9 0v5h5",
  plus: "M12 5v14M5 12h14",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  copy: "M9 9h11v11H9zM5 15H3V3h12v2",
  fork: "M8 7v10m0-7h5a5 5 0 0 0 5-5M10 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm0 14a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm10-16a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  back: "m14 6-6 6 6 6",
  arrow: "M5 12h14m-5-5 5 5-5 5",
  search: "m20 20-4.5-4.5M10.5 18a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15Z",
  refresh: "M18 8a7 7 0 1 0 1 7M18 8h-5M18 8V3",
  filter: "M4 5h16l-6 7v6l-4 2v-8L4 5Z",
  close: "m6 6 12 12M18 6 6 18",
  info: "M12 11v6m0-10v1M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
  stop: "M8 5h8a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3Z",
  chevron: "m6 9 6 6 6-6",
  check: "m5 12 4 4L19 6",
  messages: "M3 3h18v14H8l-5 4V3Zm5 5h8m-8 4h6",
  teams: "M3 8h12v13H3V8Zm3 4h6m-3 0v6M13 4a2 2 0 1 1-4 0 2 2 0 0 1 4 0M18 9h3v7a3 3 0 0 1-3 3M21 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  sun: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  moon: "M20 14A9 9 0 0 1 10 4a9 9 0 1 0 10 10Z",
};

export interface IconProps { name: string; id?: string; hidden?: boolean }
export function Icon(props: IconProps) {
  return <svg class={`ui-icon icon-${props.name}`} id={props.id}
    ref={element => createEffect(() => element.toggleAttribute("hidden", Boolean(props.hidden)))}
    viewBox="0 0 24 24" aria-hidden="true"><path d={paths[props.name] ?? paths.info} /></svg>;
}

export interface ModalProps {
  id: string;
  title: string;
  class?: string;
  titleId?: string;
  closeId?: string;
  closeLabel?: string;
  initialFocus?: string;
  toolCallId?: string;
  agentId?: string;
  actions?: JSX.Element;
  header?: JSX.Element;
  children?: JSX.Element;
}
export function Modal(props: ModalProps) {
  let opener: HTMLElement | null = null;
  let backdropPressed = false;
  const header = children(() => props.header);
  return <Dialog open={view.dialogs[props.id] === true} preventScroll={false}
    onOpenChange={open => open ? openDialog(props.id) : closeDialog(props.id)}>
    <Dialog.Portal>
      <Dialog.Overlay class="dialog-backdrop"
        onPointerDown={event => { backdropPressed = event.target === event.currentTarget; }}
        onPointerCancel={() => { backdropPressed = false; }}
        onClick={event => {
          const dismiss = backdropPressed && event.target === event.currentTarget;
          backdropPressed = false;
          if (dismiss) closeDialog(props.id);
        }} />
      <Dialog.Content as="section" id={props.id}
        class={`modal ${props.class ?? ""}`}
        data-tool-call-id={props.toolCallId} data-agent-id={props.agentId}
        onOpenAutoFocus={event => {
          backdropPressed = false;
          opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          if (props.initialFocus) {
            event.preventDefault();
            document.getElementById(props.initialFocus)?.focus();
          }
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (Object.values(view.dialogs).some(Boolean)) return;
          const focused = document.activeElement;
          if (focused instanceof HTMLElement && focused !== document.body && focused !== opener && !focused.closest(".modal[data-closed]")) return;
          if (opener?.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
        }}>
        <div class="modal-heading">
          <Dialog.Title id={props.titleId} as="h2" class={header() ? "visually-hidden" : undefined}>{props.title}</Dialog.Title>
          {header()}
          {props.actions}
          <Dialog.CloseButton id={props.closeId} class="button icon-button" aria-label={props.closeLabel ?? `Close ${props.title}`}>
            <Icon name="close" />
          </Dialog.CloseButton>
        </div>
        {props.children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog>;
}

export interface NoticeProps { id: string; class?: string; alert?: boolean }
export function Notice(props: NoticeProps) {
  return <p id={props.id} class={props.class ?? "field-help"} role={props.alert ? "alert" : "status"}
    hidden={!view.notices[props.id]}>{view.notices[props.id]}</p>;
}

export interface SessionActionsProps { actions: Pick<ApplicationActions, "selectSession" | "toggleFavorite"> }
export function SessionList(props: SessionActionsProps) {
  const groups = createMemo(() => groupSessionProjects(view.registry.sessions, new Set(view.starredProjects)));
  const collapsed = createMemo(() => new Set(view.collapsedProjects));
  return <For each={[...groups().keys()]}>{id => <ProjectGroup group={groups().get(id)!} collapsed={collapsed().has(id)} actions={props.actions} />}</For>;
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
function ProjectGroup(props: SessionActionsProps & { group: ProjectGroupData; collapsed: boolean }) {
  const collapsed = createMemo(() => props.collapsed);
  const starred = () => view.starredProjects.includes(props.group.id);
  const toggle = () => setView("collapsedProjects", collapsed()
    ? view.collapsedProjects.filter(id => id !== props.group.id) : [...view.collapsedProjects, props.group.id]);
  return <section class="project-group" data-project={props.group.path} data-machine-id={props.group.machineId} data-starred={starred()}>
    <div class="project-heading"><Button class="project-toggle" data-full-path={props.group.fullPath} aria-expanded={!collapsed()} onClick={toggle}>
      <Icon name="chevron" /><span class="project-identity"><span class="project-name" title={props.group.path}>{props.group.label}</span>
        <Show when={view.registry.multiMachine}><span class="project-machine" title={props.group.machine}>{props.group.machine}</span></Show>
      </span>
    </Button><StarButton target={{ kind: "project", machineId: props.group.machineId, cwd: props.group.path }}
      starred={starred()} label={`project ${props.group.label}`} actions={props.actions} /></div>
    <div class="project-sessions" hidden={collapsed()}><For each={props.group.sessions}>{session =>
      <InventoryRow class="session-card" data-session-id={session.id} data-generation={session.generation}
        data-draft-state={session.draftState} selected={session.selected} onClick={() => props.actions.selectSession(session.id)}
        title={session.title} tooltip={session.title} avatar={<span class="session-source-icon" />} indicator={sessionIndicator(session)}
        data-starred={session.starred}
        action={<StarButton target={{ kind: "session", sessionId: session.id }} starred={session.starred} label={`session ${session.title}`} actions={props.actions} />} />
    }</For></div>
  </section>;
}
