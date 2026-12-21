import { Tabs } from "@kobalte/core/tabs";
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { emptyProjectPlan, projectSchema, type Project, type ProjectDocument, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { setView, view } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import { projectFolderName } from "../../domain/project-groups.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { openNewSessionDialog } from "../sessions/create.tsx";
import { AliasInput } from "../sessions/inventory-aliases.tsx";
import { projectAppearance } from "../sessions/project-colors.ts";
import { SessionList, type SessionListProps } from "../sessions/list.tsx";
import { DocumentPage } from "./document.tsx";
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

export function ProjectPage(props: SessionListProps & {
  id: string; app: ApplicationActions; documents: ReturnType<typeof createDocumentWorkspace>;
}) {
  let viewport!: HTMLDivElement;
  const key = props.id;
  const [editor, setEditor] = createSignal(props.documents.get(key));
  const [returned, setReturned] = createSignal<Project>();
  const [tab, setTab] = createSignal<ProjectTab>("Overview");
  const scroll = { Overview: 0, Activity: 0, Issues: 0 };
  function selectTab(next: ProjectTab, reset = false) {
    if (viewport) scroll[tab()] = viewport.scrollTop;
    setTab(next);
    queueMicrotask(() => {
      if (viewport?.isConnected && tab() === next) viewport.scrollTop = reset ? 0 : scroll[next];
    });
  }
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
        if (next && next !== tab()) selectTab(next);
      }}>
        <Tabs.List class="project-tabs" aria-label="Project view" hidden={!session().cwd}>
          <For each={projectTabs}>{item => <Tabs.Trigger class="button" value={item}>{item}</Tabs.Trigger>}</For>
        </Tabs.List>
        <div class="project-scroll registry-scroll" ref={viewport}>
          <div class="project-body" data-tab={tab()}>
            <Show when={session().cwd} fallback={<>
              <p class="project-empty">A working directory is required to save project details.</p>
              {sessions()}
            </>}>
              <ProjectInfo target={{ machineId: session().machineId, cwd: session().cwd }} request={props.app.projectRequest}
                initial={props.app.projectRequest.cached(key)} selectSession={props.actions.selectSession}
                tab={tab()} selectTab={selectTab} editor={editor()} returned={returned()} notify={props.app.notify}
                openDocument={(project, doc, pending, trigger) => {
                  const next = props.documents.open(key, project, doc, props.app.projectRequest, pending);
                  if (!next) {
                    props.app.notify("Save or discard a pending project draft before opening another document.");
                    return;
                  }
                  opener = trigger;
                  setEditor(next);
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
  tab: ProjectTab; selectTab(tab: ProjectTab, reset?: boolean): void; intro: JSX.Element; children: JSX.Element;
  selectSession(id: string): void;
  editor: DocumentDraft | undefined; returned: Project | undefined; initial: Project | undefined;
  openDocument(project: Project, doc: ProjectDocument | undefined, pending: Promise<Project> | undefined, trigger: HTMLElement): void;
}) {
  const [project, setProject] = createSignal(props.initial);
  const [draft, setDraft] = createSignal<{ summary: string; revision: number }>();
  const [error, setError] = createSignal("");
  const [conflict, setConflict] = createSignal(false);
  const [pending, setPending] = createSignal<Project>();
  let writing: Promise<Project> | undefined;
  const busy = () => Boolean(pending());
  const current = () => pending() ?? project();
  const stale = () => {
    const editing = draft();
    return conflict() || !busy() && editing !== undefined && editing.revision !== project()?.revision;
  };
  let read: AbortController | undefined, disposed = false;
  onCleanup(() => {
    if (view.signedIn && !problem()) commitSummary();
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
      if (!draft() && next.summary !== project()?.summary) {
        setDraft({ summary: next.summary ?? "", revision: next.revision });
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
  function commitSummary() {
    const next = draft(), base = current();
    if (!next || !base || stale()) return;
    if (next.summary.trim() !== (base.summary ?? "")) void save({ ...base, summary: next.summary });
    setDraft(undefined);
  }
  function discard() {
    setDraft(undefined); setConflict(false); setError("");
  }
  const problem = () => stale() ? (draft() ? "This project changed elsewhere. Copy your edits before reloading."
    : "This project changed elsewhere. Reload before editing.") : error();
  const [milestoneId, filterMilestone] = createSignal<string>();
  const [issueId, openIssue] = createSignal<number>();
  const [visitedIssues, setVisitedIssues] = createSignal(false);
  createEffect(() => { if (props.tab === "Issues") setVisitedIssues(true); });
  function showIssues(milestone?: string, issue?: number) {
    props.selectTab("Issues", true);
    filterMilestone(milestone);
    openIssue(issue);
  }
  createEffect(() => {
    if (view.projectIssueId && view.projectId === projectKey(props.target.machineId, props.target.cwd) && current()) {
      showIssues(undefined, view.projectIssueId);
      setView("projectIssueId", undefined);
    }
  });
  const empty = emptyProjectPlan();
  const planning: PlanningProps = {
    get project() { return current()!; },
    get plan() { return current()?.plan ?? empty; },
    get disabled() { return !current() || Boolean(problem()); },
    get saving() { return busy(); },
    get issueId() { return issueId(); }, openIssue,
    get milestoneId() { return milestoneId(); },
    filterMilestone: id => id ? showIssues(id) : filterMilestone(undefined),
    save: plan => planning.disabled ? Promise.resolve(false) : save({ ...current()!, plan }, true),
    selectSession: props.selectSession,
    startSession: issue => startIssueSession(current()!, issue),
  };
  return <>
    <Show when={problem()}>
      <div class="project-problem" role="alert">{problem()}
        <Button class="button text-button" onClick={() => { discard(); void load(); }}>Reload</Button>
      </div>
    </Show>
    <Tabs.Content value="Overview" class="project-overview" forceMount hidden={props.tab !== "Overview"}>
      {props.intro}
      <input class="project-summary inline-text" id="project-summary" aria-label="Project summary" placeholder={current() ? "Add a short summary…" : ""} maxLength={280}
        value={draft()?.summary ?? current()?.summary ?? ""} title={current()?.summary} autocomplete="off" enterkeyhint="done"
        disabled={!current()} onInput={event => setDraft({ revision: draft()?.revision ?? current()!.revision, summary: event.currentTarget.value })}
        onBlur={commitSummary} onKeyDown={event => {
          if (event.isComposing || event.keyCode === 229 || !["Enter", "Escape"].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          if (event.key === "Escape") discard();
          event.currentTarget.blur();
        }} />
      <div class="project-details" aria-busy={!current() && !error() || busy()}>
        <PlanResources {...planning} documents={current()?.documents ?? []}
          openDocument={(doc, trigger) => props.openDocument(project()!, doc, writing, trigger)}>
          <Show when={current()} fallback={<div class="project-properties-placeholder" aria-hidden="true" />}>{value =>
            <ProjectProperties value={value()} busy={Boolean(problem())} save={save} />
          }</Show>
          <PlanTiming {...planning} />
        </PlanResources>
      </div>
      <Updates {...planning} latest />
      <Show when={current()} fallback={<div class="milestone-placeholder" aria-hidden="true" />}>
        <Milestones {...planning} />
      </Show>
      {props.children}
    </Tabs.Content>
    <Tabs.Content value="Activity">
      <Show when={current()}><Updates {...planning} /></Show>
    </Tabs.Content>
    <Tabs.Content value="Issues" forceMount hidden={props.tab !== "Issues"}>
      <Show when={current() && visitedIssues()}>
        <Issues {...planning} />
      </Show>
    </Tabs.Content>
  </>;
}
