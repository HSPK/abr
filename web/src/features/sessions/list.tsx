import { For, Show, createMemo } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { InventoryRow } from "../../components/inventory.tsx";
import { view, setView, type SessionRow } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { groupSessionProjects, sessionIndicator } from "../../domain/model.ts";
import { favoriteKey, type FavoriteTarget } from "../../../../src/protocol/favorites.ts";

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
