import { Tabs } from "@kobalte/core/tabs";
import { For, Show, batch, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { emptyProjectPlan, projectSchema, type Project, type ProjectDocument, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { setView, view } from "../../app/state.ts";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { projectFolderName } from "../../domain/project-groups.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { resolveId, shortId } from "../../shared/short-id.ts";
import { openNewSessionDialog } from "../sessions/create.tsx";
import { AliasInput } from "../sessions/inventory-aliases.tsx";
import { projectAppearance } from "../sessions/project-colors.ts";
import { SessionList, type SessionListProps } from "../sessions/list.tsx";
import { DocumentPage } from "./document.tsx";
import { FormattedBody } from "./document-editor.tsx";
import type { createDocumentWorkspace, DocumentDraft } from "./document-draft.ts";
import { ProjectAppearance, ProjectProperties } from "./properties.tsx";
import type { ProjectRequest } from "./client.ts";
import { PlanSection } from "./plan-section.tsx";
import { PlanResources, PlanTiming } from "./plan-facts.tsx";
import { Milestones } from "./milestones.tsx";
import { Issues } from "./issues.tsx";
import { Updates } from "./updates.tsx";
import { startIssueSession } from "./issue-launch.ts";
import type { PlanningProps } from "./plan.ts";
import "./projects.css";

const projectTabs = ["Overview", "Activity", "Issues"] as const;
type ProjectTab = typeof projectTabs[number];
const documentRoute = (id: string) => `/d/${shortId(id, 4)}`;
const milestoneRoute = (id: string) => `/m/${shortId(id, 4)}`;

export function ProjectPage(props: SessionListProps & {
  id: string; app: ApplicationActions; documents: ReturnType<typeof createDocumentWorkspace>;
}) {
  let viewport!: HTMLDivElement;
  let toolbar!: HTMLDivElement;
  let issueHost!: HTMLDivElement;
  const key = props.id;
  const [editor, setEditor] = createSignal(props.documents.get(key));
  const [returned, setReturned] = createSignal<Project>();
  const tab = createMemo<ProjectTab>(() => view.projectRoute === "/a" ? "Activity" :
    view.projectRoute.startsWith("/i") || view.projectRoute.endsWith("/i") ? "Issues" : "Overview");
  const scroll = { Overview: 0, Activity: 0, Issues: 0 };
  createEffect(on(tab, (next, previous) => {
    if (viewport && previous) scroll[previous] = viewport.scrollTop;
    queueMicrotask(() => {
      if (viewport?.isConnected && tab() === next) viewport.scrollTop = scroll[next];
    });
  }, { defer: true }));
  let opener: HTMLElement | undefined;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    if (editor() && view.signedIn) void props.documents.leave(key, props.app.notify);
  });
  function closeDocument(navigating = false) {
    setReturned(editor()?.project());
    props.documents.close(key);
    batch(() => {
      setEditor(undefined);
      if (!navigating) setView("projectRoute", "");
    });
    if (navigating) return;
    queueMicrotask(() => {
      const target = opener?.isConnected ? opener : viewport.querySelector<HTMLButtonElement>(".project-add-resource");
      target?.focus({ preventScroll: true });
    });
  }
  // New drafts acquire a permalink only after the server acknowledges their first save.
  createEffect(on(() => editor()?.saved()?.id, (id, previous) => {
    if (id && !previous && !view.projectRoute) setView("projectRoute", documentRoute(id));
  }));
  createEffect(on(() => view.projectRoute, async route => {
    const draft = editor();
    if (!draft || view.projectId !== key || route === documentRoute(draft.value().id)) return;
    const saved = !draft.error() && await draft.flush();
    if (disposed || view.projectId !== key || editor() !== draft || view.projectRoute !== route) return;
    if (saved && !draft.dirty()) closeDocument(true);
    else setView("projectRoute", draft.saved() ? documentRoute(draft.value().id) : "");
  }, { defer: true }));
  const first = createMemo(() => view.inventorySessions.find(s => projectKey(s.machineId, s.cwd) === props.id));
  const title = () => first()?.projectAlias || projectFolderName(first()?.cwd ?? "");
  const location = () => [first()?.machineName, first()?.cwd].filter(Boolean).join(" · ");
  const appearance = () => projectAppearance(key);
  const sessions = () => <PlanSection title="Sessions" actions={
    <Button class="button icon-button" aria-label="New session in project" title="New session in project"
      disabled={!first()?.machineConnected || !first()?.cwd} onClick={openNewSessionDialog}><Icon name="plus" /></Button>
  }>
    <div class="session-list">
      <SessionList projectId={props.id} viewport={viewport} actions={props.actions} selectCreation={props.selectCreation} />
    </div>
  </PlanSection>;
  return <section id="project-page" class="page-panel project-page" aria-labelledby={editor() ? "document-crumb" : "project-heading"}
    data-folder-color={appearance().color}>
    <Show keyed when={editor()}>{draft =>
      <DocumentPage draft={draft} projectName={title()} projectIcon={appearance().icon} close={closeDocument} copy={props.app.copy} />
    }</Show>
    <header class="panel-header project-header" hidden={Boolean(editor())}>
      <Show when={first()}>{session => <>
        <ProjectAppearance id={key} target={{ machineId: session().machineId, cwd: session().cwd }} save={props.app.setProjectColor} />
        <h1 class="project-header-title" id="project-heading" tabIndex="-1" aria-label={title()} title={location()}>
          <AliasInput controller={props.app.aliases} target={{ kind: "project", machineId: session().machineId, cwd: session().cwd }}
            title={title()} label="Rename project" />
        </h1>
      </>}</Show>
    </header>
    <Show when={first()} fallback={<h1 class="project-empty" id="project-heading" tabIndex="-1">This project is no longer available.</h1>}>{session =>
      <Tabs class="project-views" hidden={Boolean(editor())} value={tab()} onChange={value => {
        const next = projectTabs.find(item => item === value);
        if (next && next !== tab()) setView("projectRoute", next === "Activity" ? "/a" : next === "Issues" ? "/i" : "");
      }}>
        <div ref={issueHost} />
        <div class="project-view-bar" hidden={!session().cwd}>
          <Tabs.List class="project-tabs" aria-label="Project view">
            <For each={projectTabs}>{item => <Tabs.Trigger class="button" value={item}>{item}</Tabs.Trigger>}</For>
          </Tabs.List>
          <div class="project-view-actions plan-actions" ref={toolbar} hidden={tab() === "Activity"} />
        </div>
        <div class="project-scroll registry-scroll" ref={viewport}>
          <div class="project-body" data-tab={tab()}>
            <Show when={session().cwd} fallback={<>
              <p class="project-empty">A working directory is required to save project details.</p>
              {sessions()}
            </>}>
              <ProjectInfo target={{ machineId: session().machineId, cwd: session().cwd }} request={props.app.projectRequest}
                initial={props.app.projectRequest.cached(key)} selectSession={props.app.selectSession}
                tab={tab()} issueHost={issueHost} toolbar={toolbar} editor={editor()} returned={returned()} notify={props.app.notify}
                openDocument={(project, doc, pending, trigger) => {
                  const next = props.documents.open(key, project, doc, props.app.projectRequest, pending);
                  if (!next) {
                    props.app.notify("Save or discard a pending project draft before opening another document.");
                    return;
                  }
                  opener = trigger;
                  setEditor(next);
                  if (doc) setView("projectRoute", documentRoute(doc.id));
                }}
                intro={<div class="project-intro">
                  <ProjectAppearance id={key} target={{ machineId: session().machineId, cwd: session().cwd }} save={props.app.setProjectColor} />
                  <div class="project-title" title={location()}>
                    <AliasInput controller={props.app.aliases} target={{ kind: "project", machineId: session().machineId, cwd: session().cwd }} title={title()} />
                  </div>
                </div>}>
                {sessions()}
              </ProjectInfo>
            </Show>
          </div>
        </div>
      </Tabs>
    }</Show>
  </section>;
}

function ProjectInfo(props: {
  target: ProjectTarget; request: ProjectRequest; notify(message: string): void;
  tab: ProjectTab; issueHost: HTMLDivElement; toolbar: HTMLDivElement; intro: JSX.Element; children: JSX.Element;
  selectSession(id: string): void;
  editor: DocumentDraft | undefined; returned: Project | undefined; initial: Project | undefined;
  openDocument(project: Project, doc: ProjectDocument | undefined, pending: Promise<Project> | undefined, trigger?: HTMLElement): void;
}) {
  const [project, setProject] = createSignal(props.initial);
  const [draft, setDraft] = createSignal<Pick<Project, "summary" | "description" | "revision">>();
  let descriptionTimer: ReturnType<typeof setTimeout> | undefined;
  const [error, setError] = createSignal("");
  const [conflict, setConflict] = createSignal(false);
  const [pending, setPending] = createSignal<Project>();
  let writing: Promise<Project> | undefined;
  const busy = () => Boolean(pending());
  const current = () => pending() ?? project();
  const loading = () => !current() && !error();
  const overview = createMemo<boolean>(seen => seen || props.tab === "Overview", false);
  const stale = () => {
    const editing = draft();
    return conflict() || !busy() && editing !== undefined && editing.revision !== project()?.revision;
  };
  const reads = new AbortController();
  let lastRead = Promise.resolve();
  let readQueued = false, disposed = false;
  onCleanup(() => {
    clearTimeout(descriptionTimer);
    if (view.signedIn && !problem()) commitText();
    disposed = true;
    reads.abort();
  });

  function load() {
    // Share the next unstarted read so a conflict never waits on a pre-conflict snapshot.
    if (!disposed && !readQueued) {
      readQueued = true;
      lastRead = lastRead.then(readProject);
    }
    return lastRead;
  }
  async function readProject() {
    readQueued = false;
    if (disposed) return;
    if (!draft()) setError("");
    try {
      const next = await props.request(props.target, undefined, reads.signal);
      if (!disposed && next.revision > (project()?.revision ?? -1)) setProject(next);
    } catch (reason) {
      if (!disposed && !readQueued) setError(failureMessage(reason));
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

  async function save(next: Project, planning = false): Promise<boolean> {
    if (stale()) return false;
    if (next.revision !== current()?.revision) {
      setError("This project changed elsewhere. Check the latest values before editing again.");
      return false;
    }
    const parsed = projectSchema.safeParse(next);
    if (!parsed.success) {
      const message = planning ? parsed.error.issues[0]!.message : "Check the project details, document titles and size (256 KB total).";
      if (planning) props.notify(message);
      else setError(message);
      return false;
    }
    // Each edit builds on the optimistic snapshot but must wait for its confirmed revision.
    const previous = writing, target = props.target;
    const write = previous ? previous.then(saved => props.request(target, { ...parsed.data, revision: saved.revision }))
      : props.request(target, parsed.data);
    writing = write;
    setPending({ ...parsed.data, revision: next.revision + 1 });
    setError("");
    try {
      const saved = await write;
      if (disposed) return true;
      if (saved.revision >= (project()?.revision ?? 0)) setProject(saved);
      return true;
    } catch (reason) {
      if (writing !== write) return false;
      if (disposed) { if (view.signedIn) props.notify("Project changes were not saved."); return false; }
      if (!draft() && (next.summary !== project()?.summary || next.description !== project()?.description)) {
        setDraft({ summary: next.summary ?? "", description: next.description ?? "", revision: next.revision });
      }
      if (reason instanceof RequestFailure && reason.status === 409) {
        // A queued draft's predicted revision can coincide with another browser's write.
        setConflict(!planning || Boolean(draft()));
        if (planning) props.notify("Project changed elsewhere. Check your edits before saving again.");
        await load();
      } else if (planning) props.notify(failureMessage(reason));
      else setError(failureMessage(reason));
      return false;
    } finally {
      if (writing === write) { writing = undefined; setPending(undefined); }
    }
  }
  function commitText() {
    clearTimeout(descriptionTimer);
    const next = draft(), base = current();
    if (!next || !base || stale()) return;
    if ((next.description?.length ?? 0) > 8192) return;
    if ((next.summary !== undefined && next.summary.trim() !== (base.summary ?? "")) ||
        (next.description !== undefined && next.description !== (base.description ?? ""))) void save({ ...base, ...next });
    setDraft(undefined);
  }
  function editText(change: Pick<Project, "summary" | "description">, composing = false) {
    clearTimeout(descriptionTimer);
    setDraft(previous => ({ ...previous, revision: previous?.revision ?? current()!.revision, ...change }));
    if (change.description !== undefined && !composing) descriptionTimer = setTimeout(commitText, 650);
  }
  function discard() {
    setDraft(undefined); setConflict(false); setError("");
  }
  const problem = () => stale() ? (draft() ? "This project changed elsewhere. Copy your edits before reloading."
    : "This project changed elsewhere. Reload before editing.") : (draft()?.description?.length ?? 0) > 8192
      ? "Shorten the description to 8,192 Markdown characters to save." : error();
  const route = createMemo(() => view.projectRoute.split("/"));
  // An issue permalink identifies the drawer, not a new list behind it.
  const issueList = createMemo<string>(previous => {
    if (props.tab !== "Issues") return "/i";
    return view.projectRoute.endsWith("/i") ? view.projectRoute : previous;
  }, "/i");
  const milestone = createMemo(() => {
    const parts = props.tab === "Issues" ? issueList().split("/") : route();
    return parts[1] === "m" ? resolveId(current()?.plan?.milestones.map(item => item.id) ?? [], parts[2]) : undefined;
  });
  const linkedDocument = createMemo(() => {
    if (route()[1] !== "d") return;
    const documents = project()?.documents ?? [];
    const id = resolveId(documents.map(doc => doc.id), route()[2]);
    return documents.find(doc => doc.id === id);
  });
  createEffect(() => {
    const doc = linkedDocument();
    if (doc && !props.editor && view.projectId === projectKey(props.target.machineId, props.target.cwd)) {
      props.openDocument(project()!, doc, writing);
    }
  });
  const empty = emptyProjectPlan();
  const planning: PlanningProps = {
    request: props.request,
    get project() { return current()!; },
    get plan() { return current()?.plan ?? empty; },
    get disabled() { return !current() || Boolean(problem()); },
    get saving() { return busy(); },
    get issueId() { return route()[1] === "i" && route()[2] ? Number(route()[2]) : undefined; },
    openIssue: id => setView("projectRoute", id ? `/i/${id}` : issueList()),
    get milestoneId() { return props.tab === "Issues" ? milestone() : undefined; },
    filterMilestone: id => setView("projectRoute", id ? `${milestoneRoute(id)}/i` : "/i"),
    get editingMilestone() { return props.tab === "Overview" ? milestone() : undefined; },
    editMilestone: id => setView("projectRoute", id ? milestoneRoute(id) : ""),
    save: plan => planning.disabled ? Promise.resolve(false) : save({ ...current()!, plan }, true),
    selectSession: props.selectSession,
    startSession: issue => startIssueSession(current()!, issue),
  };
  const properties = (labeled = false) => <>
    <Show when={labeled}><span>Status</span></Show>
    <ProjectProperties value={planning.project} busy={Boolean(problem())} save={save} />
    <PlanTiming {...planning} labeled={labeled} />
  </>;
  return <>
    <Show when={loading()}><LoadingPlaceholder label="Loading project" variant="overlay" /></Show>
    <Show when={current() && !props.editor && !busy() && (route()[1] === "d" && !linkedDocument() || route()[1] === "m" && !milestone())}>
      <div class="project-problem" role="alert">This project link is no longer available.
        <Button class="button text-button" onClick={() => setView("projectRoute", "")}>Back to project</Button>
      </div>
    </Show>
    <Show when={problem()}>
      <div class="project-problem" role="alert">{problem()}
        <Button class="button text-button" onClick={() => { discard(); void load(); }}>Reload</Button>
      </div>
    </Show>
    <Tabs.Content value="Overview" class="project-overview" forceMount={overview()} hidden={props.tab !== "Overview"}>
      {props.intro}
      <input class="project-summary inline-text" id="project-summary" aria-label="Project summary" placeholder={current() ? "Add a short summary…" : ""} maxLength={280}
        value={draft()?.summary ?? current()?.summary ?? ""} title={current()?.summary} autocomplete="off" enterkeyhint="done"
        disabled={!current()} onInput={event => editText({ summary: event.currentTarget.value })}
        onBlur={commitText} onKeyDown={event => {
          if (event.isComposing || event.keyCode === 229 || !["Enter", "Escape"].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          if (event.key === "Escape") discard();
          event.currentTarget.blur();
        }} />
      <div class="project-details" aria-busy={loading() || busy()}>
        <Show when={current()}>{value =>
          <PlanResources {...planning} documents={value().documents}
            openDocument={(doc, trigger) => props.openDocument(project()!, doc, writing, trigger)}>
            <Show when={props.tab !== "Issues"}>{properties()}</Show>
          </PlanResources>
        }</Show>
      </div>
      <Show when={current()}>
        <Updates {...planning} latest />
        <section class="project-description" aria-label="Description" onFocusOut={commitText}>
          <div class="project-section-title"><h2>Description</h2></div>
          <FormattedBody label="Project description" placeholder="Add description…" locked={false}
            value={draft()?.description ?? current()?.description ?? ""} change={(description, composing) => editText({ description }, composing)} />
        </section>
        <Milestones {...planning} />
      </Show>
      <Show when={!loading()}>{props.children}</Show>
    </Tabs.Content>
    <Tabs.Content value="Activity">
      <Show when={current()}><Updates {...planning} /></Show>
    </Tabs.Content>
    <Tabs.Content value="Issues" forceMount hidden={props.tab !== "Issues"}>
      <Issues {...planning} issueHost={props.issueHost} toolbar={props.toolbar} active={props.tab === "Issues"} ready={!!current()} saveProject={save}>
        <Show when={props.tab === "Issues"}>{properties(true)}</Show>
      </Issues>
    </Tabs.Content>
  </>;
}
