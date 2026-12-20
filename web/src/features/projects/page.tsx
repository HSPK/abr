import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { projectSchema, type Project, type ProjectDocument, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import { projectFolderName } from "../../domain/project-groups.ts";
import { openContextMenu } from "../../shared/menu-trigger.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { openNewSessionDialog } from "../sessions/create.tsx";
import { SessionList, type SessionListProps } from "../sessions/list.tsx";
import { DocumentPage } from "./document.tsx";
import type { createDocumentWorkspace, DocumentDraft } from "./document-draft.ts";
import { ProjectMark, ProjectProperties } from "./properties.tsx";
import type { ProjectRequest } from "./client.ts";
import "./projects.css";

export function ProjectPage(props: SessionListProps & {
  id: string; app: ApplicationActions; documents: ReturnType<typeof createDocumentWorkspace>;
}) {
  let viewport!: HTMLDivElement;
  const key = props.id;
  const [editor, setEditor] = createSignal(props.documents.get(key));
  const [returned, setReturned] = createSignal<Project>();
  let opener: HTMLElement | undefined;
  onCleanup(() => { if (editor() && view.signedIn) void props.documents.leave(key, props.app.notify); });
  function closeDocument() {
    setReturned(editor()?.project());
    props.documents.close(key);
    setEditor(undefined);
    queueMicrotask(() => {
      const target = opener?.isConnected ? opener : viewport.querySelector<HTMLButtonElement>(".project-add-resource");
      target?.focus({ preventScroll: true });
    });
  }
  const [sessionsOnly, setSessionsOnly] = createSignal(false);
  const listOnly = () => sessionsOnly() && !view.compact;
  function switchView(only: boolean) {
    setSessionsOnly(only);
    viewport.scrollTop = 0;
  }
  const first = createMemo(() => view.inventorySessions.find(s => projectKey(s.machineId, s.cwd) === props.id));
  const title = () => first()?.projectAlias || projectFolderName(first()?.cwd ?? "");
  return <section id="project-page" class="page-panel project-page" aria-labelledby={editor() ? "document-crumb" : "project-heading"}
    data-folder-color={view.projectColors[props.id]?.color ?? "default"}>
    <Show keyed when={editor()}>{draft =>
      <DocumentPage draft={draft} projectName={title()} close={closeDocument} copy={props.app.copy} />
    }</Show>
    <header class="panel-header inventory-heading project-header" hidden={Boolean(editor())}>
      <div class="project-breadcrumb">
        <Button class="project-inline project-root" onClick={() => props.app.showSessions()}>Projects</Button>
        <Show when={!view.compact}>
          <Icon name="chevron" />
          <ProjectMark />
          <span class="project-crumb-title" id={listOnly() && first() ? "project-heading" : undefined} tabIndex="-1">{title()}</span>
        </Show>
        <Show when={first()}>{session =>
          <Button class="button icon-button" aria-label="Project actions" title="Project actions" aria-haspopup="menu"
            data-project-menu="" data-project={session().cwd} data-machine-id={session().machineId}
            onClick={event => openContextMenu(event.currentTarget)}><Icon name="ellipsis" /></Button>
        }</Show>
      </div>
      <Show when={!view.compact}>
        <div class="project-views" role="group" aria-label="Project view">
          <Button class="project-inline" aria-pressed={!sessionsOnly()} onClick={() => switchView(false)}><Icon name="file" />Overview</Button>
          <Button class="project-inline" aria-pressed={sessionsOnly()} onClick={() => switchView(true)}><Icon name="messages" />Sessions</Button>
        </div>
      </Show>
      <Button class="button icon-button" aria-label="Close project" onClick={() => props.app.openWorkspace("sessions")}><Icon name="close" /></Button>
    </header>
    <div class="project-scroll registry-scroll" ref={viewport} hidden={Boolean(editor())}>
      <Show when={first()} fallback={<h1 class="project-empty" id="project-heading" tabIndex="-1">This project is no longer available.</h1>}>{session =>
        <div class="project-body" data-sessions-only={listOnly()}>
          <div class="project-overview" hidden={listOnly()}>
            <div class="project-intro">
              <div class="project-emblem"><ProjectMark /></div>
              <h1 class="project-title" id={listOnly() ? undefined : "project-heading"} tabIndex="-1">
                <Button title="Set project alias" onClick={() => props.app.aliases.open({
                  kind: "project", machineId: session().machineId, cwd: session().cwd,
                }, projectFolderName(session().cwd))}>{title()}</Button>
              </h1>
            </div>
            <Show when={session().cwd} fallback={<p class="project-empty">A working directory is required to save project details.</p>}>
              <ProjectInfo target={{ machineId: session().machineId, cwd: session().cwd }} request={props.app.projectRequest}
                editor={editor()} returned={returned()} openDocument={(project, doc, pending, trigger) => {
                  const next = props.documents.open(key, project, doc, props.app.projectRequest, pending);
                  if (!next) {
                    props.app.notify("Save or discard a pending project draft before opening another document.");
                    return;
                  }
                  opener = trigger;
                  setEditor(next);
                }}
                machine={session().machineName} copyPath={() => void props.app.copy(session().cwd, "Workspace path copied")} />
            </Show>
          </div>
          <section class="project-session-section" aria-label="Project sessions">
            <div class="project-section-title">
              <h2>Sessions <Show when={!view.compact || view.projectSessions.length > 1}><span>{view.projectSessions.length}</span></Show></h2>
              <Button class="button icon-button" aria-label="New session in project" title="New session in project"
                disabled={!session().machineConnected || !session().cwd} onClick={openNewSessionDialog}><Icon name="plus" /></Button>
            </div>
            <div class="session-list">
              <SessionList projectId={props.id} viewport={viewport} actions={props.actions} selectCreation={props.selectCreation} />
            </div>
          </section>
        </div>
      }</Show>
    </div>
  </section>;
}

function ProjectInfo(props: {
  target: ProjectTarget; request: ProjectRequest; machine: string; copyPath(): void;
  editor: DocumentDraft | undefined; returned: Project | undefined;
  openDocument(project: Project, doc: ProjectDocument | undefined, pending: Promise<Project> | undefined, trigger: HTMLElement): void;
}) {
  const [project, setProject] = createSignal<Project>();
  const [draft, setDraft] = createSignal<Project>();
  const [error, setError] = createSignal("");
  const [pending, setPending] = createSignal<Project>();
  let writing: Promise<Project> | undefined;
  const busy = () => Boolean(pending());
  const current = () => pending() ?? project();
  const documentsById = createMemo(() => new Map(current()?.documents.map(doc => [doc.id, doc])));
  const stale = () => {
    const editing = draft();
    return !busy() && editing !== undefined && editing.revision !== project()?.revision;
  };
  let read: AbortController | undefined, disposed = false;
  let summaryTrigger: HTMLButtonElement | undefined;
  function cancel() {
    setDraft(undefined);
    setError("");
    queueMicrotask(() => {
      if (!disposed && document.activeElement === document.body) summaryTrigger?.focus({ preventScroll: true });
    });
  }
  onCleanup(() => {
    disposed = true;
    read?.abort();
  });

  async function load() {
    read?.abort();
    const controller = read = new AbortController();
    if (!draft()) setError("");
    try {
      const next = await props.request(props.target, undefined, controller.signal);
      if (!controller.signal.aborted && next.revision > (project()?.revision ?? -1)) setProject(next);
    } catch (reason) {
      if (!controller.signal.aborted) setError(failureMessage(reason));
    }
  }
  createEffect(on(() => view.projectRefresh, () => void load()));
  createEffect(() => {
    const next = props.returned;
    if (next && next.revision > (project()?.revision ?? -1)) setProject(next);
  });
  createEffect(() => {
    const latest = project();
    if (latest) props.editor?.receive(latest);
  });

  async function save(next: Project) {
    if (busy() || stale()) return;
    if (next.revision !== project()?.revision) {
      setError("This project changed elsewhere. Check the latest values before editing again.");
      return;
    }
    const parsed = projectSchema.safeParse(next);
    if (!parsed.success) {
      setError("Check the progress, document titles and size (256 KB total).");
      return;
    }
    const editing = Boolean(draft());
    setPending(parsed.data);
    setError("");
    try {
      writing = props.request(props.target, parsed.data);
      const saved = await writing;
      if (disposed) return;
      if (saved.revision >= (project()?.revision ?? 0)) setProject(saved);
      if (editing) cancel();
    } catch (reason) {
      if (disposed) return;
      if (reason instanceof RequestFailure && reason.status === 409) {
        await load();
        if (!stale() && !error()) setError("This project changed elsewhere. Check the latest values before editing again.");
      } else setError(failureMessage(reason));
    } finally { writing = undefined; setPending(undefined); }
  }
  const problem = () => stale()
    ? "This project changed elsewhere. Copy your changes before closing to see the latest version."
    : error();
  return <>
    <Show when={!draft() && problem()}>
      <div class="project-problem" role="alert">{problem()}
        <Show when={!stale()}><Button class="button text-button" onClick={() => void load()}>Reload</Button></Show>
      </div>
    </Show>
    <Show when={current()} fallback={<Show when={!error()}><p class="project-empty" role="status">Loading project…</p></Show>}>{value => <>
      <Show when={draft()} fallback={
        <Button ref={summaryTrigger} class="project-summary-text" aria-label="Edit summary" title="Edit summary" disabled={busy()}
          data-empty={!value().summary} onClick={() => {
            setDraft(value());
            window.document.getElementById("project-summary")?.focus();
          }}>
          {value().summary || <Show when={!view.compact}>Add summary</Show>}<Icon name="edit" />
        </Button>
      }>
        <form class="project-summary-editor" onSubmit={event => {
          event.preventDefault();
          const next = draft();
          if (next) void save(next);
        }}>
          <input class="project-summary" id="project-summary" aria-label="Project summary" placeholder="Add summary" maxLength={280}
            value={draft()?.summary ?? ""} disabled={busy()} onInput={event => setDraft({ ...draft()!, summary: event.currentTarget.value })}
            onKeyDown={event => {
              if (!event.isComposing && event.key === "Escape" && !busy()) { event.preventDefault(); cancel(); }
            }} />
          <Button class="button icon-button" aria-label="Cancel summary" disabled={busy()} onClick={cancel}><Icon name="close" /></Button>
          <Button class="button icon-button" aria-label="Save summary" type="submit" disabled={busy() || stale()}><Icon name="check" /></Button>
        </form>
        <Show when={problem()}><div class="project-problem" role="alert">{problem()}</div></Show>
      </Show>
      <div class="project-details">
        <ProjectProperties value={value()} busy={busy() || Boolean(draft())} save={save} />
        <div class="project-facts project-identity">
          <span class="project-label">Workspace</span>
          <Button class="project-inline project-location" onClick={props.copyPath} title={`Copy path: ${props.target.cwd}`} aria-label={`Copy path: ${props.target.cwd}`}>
            <Icon name="folder" /><span>{props.machine}</span>
            <span class="project-path">
              <For each={props.target.cwd.split(/(?<=[/\\])/)}>{part => <>{part}<wbr /></>}</For>
            </span>
            <Icon name="copy" />
          </Button>
        </div>
        <section class="project-facts project-documents" aria-label="Project documents" data-empty={!value().documents.length}>
          <span class="project-label">Resources</span>
          <div class="project-values project-resources">
            <For each={[...documentsById().keys()]}>{id =>
              <Button class="project-inline project-document-row" disabled={Boolean(draft())}
                onClick={event => props.openDocument(project()!, documentsById().get(id), writing, event.currentTarget)}>
                <Icon name="file" /><span>{documentsById().get(id)?.title}</span>
              </Button>
            }</For>
            <Button class="project-inline project-add-resource" aria-label="New document" title="New document"
              disabled={Boolean(draft()) || value().documents.length >= 32}
              onClick={event => props.openDocument(project()!, undefined, writing, event.currentTarget)}>
              <Icon name="plus" /><Show when={!value().documents.length}>{view.compact ? "Document" : "Add document"}</Show>
            </Button>
          </div>
        </section>
      </div>
    </>}</Show>
  </>;
}
