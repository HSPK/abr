import { Tabs } from "@kobalte/core/tabs";
import { For, Show, batch, createEffect, createMemo, createRenderEffect, createSignal, on, onCleanup, type JSX } from "solid-js";
import { unwrap } from "solid-js/store";
import { Portal } from "solid-js/web";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { emptyProjectPlan, projectSchema, type Project, type ProjectDocument, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { setView, view } from "../../app/state.ts";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { HeaderTrail } from "../../components/header-trail.tsx";
import { PaneResize, paneWidth } from "../../components/pane-resize.tsx";
import { projectFolderName } from "../../domain/project-groups.ts";
import { inlineEditKey } from "../../shared/inline-edit.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { createScrollIndicator } from "../../shared/scrollbar.ts";
import { resolveId, shortId } from "../../shared/short-id.ts";
import { AliasInput } from "../sessions/inventory-aliases.tsx";
import { projectAppearance } from "../sessions/project-colors.ts";
import { SessionList, type SessionListProps } from "../sessions/list.tsx";
import { DocumentPage } from "./document.tsx";
import { FormattedBody } from "./document-editor.tsx";
import type { createDocumentWorkspace, DocumentDraft } from "./document-draft.ts";
import { ProjectCrumb, ProjectMark } from "./identity.tsx";
import { ProjectAppearance, ProjectProperties } from "./properties.tsx";
import { PlanSection } from "./plan-section.tsx";
import { PlanResources } from "./plan-facts.tsx";
import { ProjectInsights } from "./issue-insights.tsx";
import { Milestones } from "./milestones.tsx";
import { navigationForProject, type ProjectNavigation } from "./navigation.ts";
import { Issues } from "./issues.tsx";
import { IssueSurface } from "./issues-detail.tsx";
import { Updates } from "./updates.tsx";
import type { PlanningProps } from "./plan.ts";
import "./projects.css";

const projectTabs = ["Overview", "Activity", "Issues"] as const;
type ProjectTab = typeof projectTabs[number];
const documentRoute = (id: string) => `/d/${shortId(id, 4)}`;
const milestoneRoute = (id: string) => `/m/${shortId(id, 4)}`;

// Validation clones every collection, even when only the summary or revision changed.
// Compare the parsed JSON fields without serializing issue images or document bodies.
function sameProjectValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameProjectValue(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const before = a as Record<string, unknown>, after = b as Record<string, unknown>;
  for (const key in before) if (!sameProjectValue(before[key], after[key])) return false;
  for (const key in after) if (after[key] !== undefined && !Object.hasOwn(before, key)) return false;
  return true;
}

function projectList<T>(read: () => T[]) {
  return createMemo<T[]>(read, [], { equals: sameProjectValue });
}

// Reconcile once so consumers can compare the whole issue list by identity.
// On optimistic writes the unparsed source identifies unchanged validated rows.
function displayedIssues(before: ProjectIssue[], after: ProjectIssue[], source?: ProjectIssue[]) {
  if (before === after || before === source) return before;
  let changed: ProjectIssue[] | undefined;
  for (let i = 0; i < after.length; i++) {
    const prior = before[i], row = after[i]!;
    if (prior && (source?.[i] === prior || sameProjectValue(prior, row))) changed?.push(prior);
    else (changed ??= before.slice(0, i)).push(row);
  }
  return changed ?? (before.length === after.length ? before : before.slice(0, after.length));
}

// Keep the validated response in project(). Only the displayed snapshot can
// share rows with a pending edit, including when a refresh or rollback wins.
function displayedProject(previous: Project | undefined, next: Project | undefined) {
  if (!previous || !next || previous === next) return next;
  const before = previous.plan?.issues;
  if (before && next.plan && before !== next.plan.issues) {
    const issues = displayedIssues(before, next.plan.issues);
    next = { ...next, plan: { ...next.plan, issues } };
    if (issues !== before) return next;
  }
  // A competing write can have the exact revision predicted by the optimistic edit.
  return previous.revision === next.revision && sameProjectValue(previous, next) ? previous : next;
}

export function ProjectPage(props: SessionListProps & {
  id: string; app: ApplicationActions; documents: ReturnType<typeof createDocumentWorkspace>;
}) {
  let viewport!: HTMLDivElement;
  const showScrollbar = createScrollIndicator();
  let toolbar!: HTMLDivElement;
  let issueHost!: HTMLDivElement;
  let workspace!: HTMLDivElement;
  let insightsHost!: HTMLElement;
  const key = props.id;
  const [editor, setEditor] = createSignal(props.documents.get(key));
  const [returned, setReturned] = createSignal<Project>();
  const [preferredWidth, setPreferredWidth] = createSignal<number | null>(null);
  const size = paneWidth(() => workspace, preferredWidth, 360, 256, Infinity, 358);
  const overlay = createMemo(() => view.compact || size.max() === size.min);
  const [insights, setInsights] = createSignal(!overlay());
  createEffect(on(overlay, narrow => setInsights(!narrow), { defer: true }));
  function showContent() {
    if (overlay()) setInsights(false);
  }
  const tab = createMemo<ProjectTab>(() => view.projectRoute === "/a" ? "Activity" :
    view.projectRoute.startsWith("/i") || view.projectRoute.endsWith("/i") ? "Issues" : "Overview");
  const navigation = navigationForProject(key);
  const { scroll } = navigation;
  createEffect(() => { navigation.route = view.projectRoute; });
  createEffect(on(tab, (next, previous) => {
    // Scroll events already recorded the outgoing tab. Reading after the switch
    // forces layout and can capture a position clamped to the incoming content.
    if (!scroll[next] && (!previous || !scroll[previous])) return;
    queueMicrotask(() => {
      if (viewport?.isConnected && tab() === next) viewport.scrollTop = scroll[next];
    });
  }));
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
  const first = createMemo(() => {
    // Track inventory publication and the selected row, not every preceding session.
    view.inventoryRevision;
    const sessions = view.inventorySessions;
    const index = unwrap(sessions).findIndex(s => projectKey(s.machineId, s.cwd) === key);
    return index < 0 ? undefined : sessions[index];
  });
  const title = () => first()?.projectAlias || projectFolderName(first()?.cwd ?? "");
  const appearance = () => projectAppearance(key);
  const sessions = () => <PlanSection title="Sessions" actions={
    <Button class="button icon-button" aria-label="New session in project"
      disabled={!first()?.machineConnected || !first()?.cwd} onClick={() => props.app.conversations.open(first())}><Icon name="compose" /></Button>
  }>
    <div class="session-list">
      <SessionList projectId={props.id} actions={props.actions} selectCreation={props.selectCreation} />
    </div>
  </PlanSection>;
  return <section id="project-page" class="page-panel project-page" aria-labelledby={editor() ? "document-crumb" : "project-heading"}
    data-folder-color={appearance().color}>
    <Show keyed when={editor()}>{draft =>
      <DocumentPage draft={draft} projectName={title()} projectIcon={appearance().icon} close={closeDocument} copy={props.app.copy} />
    }</Show>
    <header class="panel-header project-header" hidden={Boolean(editor())}>
      <Show when={first()}>{session => <>
        <HeaderTrail class="project-trail">
          <div class="project-crumb-host">
            <Show when={session().cwd} fallback={<>
              <span class="project-emblem"><ProjectMark icon={appearance().icon} /></span>
              <h1 id="project-heading" tabIndex="-1">{title()}</h1>
            </>}>
              <h1 class="project-header-title" id="project-heading" tabIndex="-1">
                <ProjectCrumb session={session()} open={id => {
                  props.actions.openProject(id);
                  showContent();
                }} />
              </h1>
            </Show>
          </div>
          <div id="project-issue-header" class="issue-header-host" />
        </HeaderTrail>
        <div id="project-issue-actions" />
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
            <For each={projectTabs}>{item => <Tabs.Trigger class="button chip" value={item}>{item}</Tabs.Trigger>}</For>
          </Tabs.List>
          <div class="project-view-actions plan-actions" ref={toolbar} hidden={tab() === "Activity"} />
          <Button class="button chip icon-button project-insights-toggle" aria-label="Project insights"
            aria-expanded={insights()} aria-controls="issue-insights" onClick={() => setInsights(!insights())}>
            <Icon name="sidebar" />
          </Button>
        </div>
        <div class="project-workspace" ref={workspace} style={{ "--insights-width": `${size.width()}px` }}>
          <div class="project-insights-frame" data-overlay={overlay() || undefined} hidden={!session().cwd} inert={!insights()}>
            <PaneResize label="Resize project insights" controls="project-content issue-insights" direction="left"
              width={size.width()} min={size.min} max={size.max()} preferred={preferredWidth()} change={setPreferredWidth}
              disabled={!insights() || overlay() || !!editor()} />
            <aside ref={insightsHost} id="issue-insights" class="project-insights issue-insights" aria-label="Project insights" />
          </div>
          <div id="project-content" class="project-scroll registry-scroll" ref={viewport}
            onScroll={() => {
              scroll[tab()] = viewport.scrollTop;
              if (tab() === "Overview") showScrollbar(viewport);
            }}
            inert={!!session().cwd && overlay() && insights()}>
            <div class="project-body" data-tab={tab()}>
              <Show when={session().cwd} fallback={<>
                <p class="project-empty">A working directory is required to save project details.</p>
                {sessions()}
              </>}>
                <ProjectInfo target={{ machineId: session().machineId, cwd: session().cwd }} request={props.app.projectRequest}
                  initial={props.app.projectRequest.cached(key)} agent={props.app.issueAgent} navigation={navigation}
                  startSession={(task, action) => props.app.conversations.openIssue(task, action)}
                  tab={tab()} insightsHost={insightsHost} insightsOpen={insights()} showContent={showContent} issueHost={issueHost} toolbar={toolbar}
                  editor={editor()} returned={returned()} notify={props.app.notify}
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
                    <div class="project-title">
                      <AliasInput controller={props.app.aliases} target={{ kind: "project", machineId: session().machineId, cwd: session().cwd }} title={title()} />
                    </div>
                  </div>}>
                  {sessions()}
                </ProjectInfo>
              </Show>
            </div>
          </div>
        </div>
      </Tabs>
    }</Show>
  </section>;
}

function ProjectInfo(props: {
  target: ProjectTarget; request: ApplicationActions["projectRequest"]; notify(message: string): void;
  navigation: ProjectNavigation;
  tab: ProjectTab; insightsHost: HTMLElement; insightsOpen: boolean; showContent(): void;
  issueHost: HTMLDivElement; toolbar: HTMLDivElement; intro: JSX.Element; children: JSX.Element;
  agent: PlanningProps["agent"];
  startSession: PlanningProps["startSession"];
  editor: DocumentDraft | undefined; returned: Project | undefined; initial: Project | undefined;
  openDocument(project: Project, doc: ProjectDocument | undefined, pending: Promise<Project> | undefined, trigger?: HTMLElement): void;
}) {
  const [project, setProject] = createSignal(props.initial);
  const [loaded, setLoaded] = createSignal(false);
  const [draft, setDraft] = createSignal<Pick<Project, "summary" | "description" | "revision">>();
  let descriptionTimer: ReturnType<typeof setTimeout> | undefined;
  const [error, setError] = createSignal("");
  const [conflict, setConflict] = createSignal(false);
  const [pending, setPending] = createSignal<Project>();
  let writing: Promise<Project> | undefined;
  const busy = createMemo(() => Boolean(pending()));
  const current = createMemo<Project | undefined>(previous => pending() ?? displayedProject(previous, project()));
  const ready = createMemo(() => Boolean(current()));
  const loading = createMemo(() => !ready() && !error());
  const overview = createMemo<boolean>(seen => seen || props.tab === "Overview", false);
  const activity = createMemo<boolean>(seen => seen || props.tab === "Activity", false);
  const stale = () => {
    const editing = draft();
    return conflict() || !busy() && editing !== undefined && editing.revision !== project()?.revision;
  };
  const reads = new AbortController();
  let lastRead = Promise.resolve<Project | undefined>(undefined);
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
      const focus = selection();
      const next = await props.request.open(project() ?? props.target, reads.signal, focus);
      if (disposed || focus.issue !== selection().issue || focus.document !== selection().document) {
        if (!disposed) void load();
        return;
      }
      batch(() => {
        if (next.revision > (project()?.revision ?? -1) ||
            next.revision === project()?.revision && !props.request.hasDetail(project(), focus)) setProject(next);
        setLoaded(true);
      });
      return next;
    } catch (reason) {
      if (!disposed && !readQueued) setError(failureMessage(reason));
    }
  }
  createEffect(on(() => view.projectRefresh, revision => props.request.shareRefresh(props.target, revision, load())));
  createEffect(() => {
    const next = props.returned;
    if (next && next.revision > (project()?.revision ?? -1)) setProject(next);
  });
  createEffect(() => {
    const latest = project();
    const editor = props.editor;
    if (latest && editor && (!editor.saved() || props.request.hasDetail(latest, { document: editor.value().id }) ||
        !latest.documents.some(row => row.id === editor.value().id))) editor.receive(latest);
  });

  async function save(next: Project, planning?: "edit" | "create"): Promise<boolean> {
    if (stale()) return false;
    const base = current();
    if (next.revision !== base?.revision) {
      setError("This project changed elsewhere. Check the latest values before editing again.");
      return false;
    }
    // Unchanged originals have already been validated. Do not decode them on every comment or status edit.
    const originals = new Map<number, ProjectIssue["images"]>();
    const issuesById = new Map(base.plan?.issues.map(item => [item.id, item]));
    const parsed = projectSchema.safeParse(next.plan ? { ...next, plan: { ...next.plan, issues: next.plan.issues.map(item => {
      if (!item.images || item.images !== issuesById.get(item.id)?.images) return item;
      originals.set(item.id, item.images);
      return { ...item, images: undefined };
    }) } } : next);
    if (!parsed.success) {
      const message = planning ? parsed.error.issues[0]!.message : "Check the project details and document titles.";
      if (planning) props.notify(message);
      else setError(message);
      return false;
    }
    if (originals.size) {
      for (const item of parsed.data.plan!.issues) if (originals.has(item.id)) item.images = originals.get(item.id);
    }
    // Each edit builds on the optimistic snapshot but must wait for its confirmed revision.
    const previous = writing;
    const write = previous ? previous.then(saved => props.request(saved, { ...parsed.data, revision: saved.revision }))
      : props.request(project()!, parsed.data, undefined, selection());
    writing = write;
    const optimistic = { ...parsed.data, revision: next.revision + 1 };
    if (optimistic.plan && next.plan) {
      // Only reuse immutable rows from the current validated snapshot. Keep the
      // parsed request and the eventual server response independent of this projection.
      const rows = displayedIssues(issues(), optimistic.plan.issues, next.plan.issues);
      optimistic.plan = { ...optimistic.plan, issues: rows };
    }
    batch(() => {
      setPending(optimistic);
      setError("");
    });
    try {
      const saved = await write;
      if (disposed) return true;
      if (saved.revision >= (project()?.revision ?? 0)) setProject(saved);
      return true;
    } catch (reason) {
      if (writing !== write) return false;
      if (disposed) { if (view.signedIn) props.notify("Project changes were not saved."); return false; }
      if (planning !== "create" && !draft() && (next.summary !== project()?.summary || next.description !== project()?.description)) {
        setDraft({ summary: next.summary ?? "", description: next.description ?? "", revision: next.revision });
      }
      if (reason instanceof RequestFailure && reason.status === 409) {
        // A queued draft's predicted revision can coincide with another browser's write.
        setConflict(!planning || Boolean(draft()));
        if (planning === "edit") props.notify("Project changed elsewhere. Check your edits before saving again.");
        await load();
        if (planning === "create") throw reason;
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
  const problem = createMemo(() => stale() ? (draft() ? "This project changed elsewhere. Copy your edits before reloading."
    : "This project changed elsewhere. Reload before editing.") : (draft()?.description?.length ?? 0) > 8192
      ? "Shorten the description to 8,192 Markdown characters to save." : error());
  const disabled = createMemo(() => !ready() || Boolean(problem()));
  const empty = emptyProjectPlan();
  const plan = () => current()?.plan ?? empty;
  const nextIssue = createMemo(() => plan().nextIssue);
  const issues = createMemo(() => {
    const rows = plan().issues;
    return rows.length ? rows : empty.issues;
  });
  const milestones = projectList(() => plan().milestones);
  const updates = projectList(() => plan().updates);
  const resources = projectList(() => plan().resources);
  const health = createMemo(() => plan().health);
  const targetDate = createMemo(() => plan().targetDate);
  const resourceDocuments = projectList(() => current()?.documents ?? []);
  // Switching between plain tabs doesn't change any resource or its backing list.
  const resource = createMemo(() => {
    const path = view.projectRoute;
    return !path || path === "/a" || path === "/i" ? undefined : path.split("/");
  });
  const issueId = createMemo(() => {
    const parts = resource();
    return parts?.[1] === "i" && parts[2] ? Number(parts[2]) : undefined;
  });
  // A cached issue can still list a session that was unlinked while we were away.
  onCleanup(props.agent.bindProject(() => loaded() && !busy() ? project() : undefined));
  const projectId = projectKey(props.target.machineId, props.target.cwd);
  createRenderEffect(on([issueId, loaded, () => !loaded() && !!error()], ([id, confirmed, failed]) => {
    if (!id || failed) return;
    const cancel = props.agent.restore(projectId, id, confirmed ? project() : undefined);
    if (cancel) onCleanup(cancel);
  }));
  // An issue permalink identifies the drawer, not a new list behind it.
  const issueList = createMemo<string>(previous => {
    if (!resource() || props.tab !== "Issues") return "/i";
    return view.projectRoute.endsWith("/i") ? view.projectRoute : previous;
  }, props.navigation.issueList);
  createEffect(() => { props.navigation.issueList = issueList(); });
  const milestone = createMemo(() => {
    const parts = issueList() === "/i" ? resource() : issueList().split("/");
    return parts?.[1] === "m" ? resolveId(milestones().map(item => item.id), parts[2]) : undefined;
  });
  const milestoneFilter = createMemo(() => issueList() === "/i" ? undefined : milestone());
  const editingMilestone = createMemo(() => resource()?.[1] === "m" && props.tab === "Overview" ? milestone() : undefined);
  const linkedDocument = createMemo(() => {
    const parts = resource();
    if (parts?.[1] !== "d") return;
    const documents = project()?.documents ?? [];
    const id = resolveId(documents.map(doc => doc.id), parts[2]);
    return documents.find(doc => doc.id === id);
  });
  const missingResource = createMemo(() => resource()?.[1] === "d" ? !linkedDocument() : resource()?.[1] === "m" && !milestone());
  function selection() {
    return { issue: issueId(), document: linkedDocument()?.id };
  }
  const detailReady = createMemo(() => props.request.hasDetail(project(), selection()));
  createEffect(on([issueId, () => linkedDocument()?.id, loaded, busy], () => {
    if (loaded() && !busy() && !detailReady()) void load();
  }));
  let documentTrigger: HTMLElement | undefined;
  createEffect(() => {
    const doc = linkedDocument();
    if (doc && detailReady() && !props.editor && view.projectId === projectKey(props.target.machineId, props.target.cwd)) {
      props.openDocument(project()!, doc, writing, documentTrigger);
      documentTrigger = undefined;
    }
  });
  const planning: PlanningProps = {
    request: props.request,
    get project() { return current()!; },
    // Retained tabs subscribe to individual fields; spreading the plan still reads every current value.
    plan: {
      get nextIssue() { return nextIssue(); },
      get issues() { return issues(); },
      get milestones() { return milestones(); },
      get updates() { return updates(); },
      get resources() { return resources(); },
      get health() { return health(); },
      get targetDate() { return targetDate(); },
    },
    get disabled() { return disabled(); },
    get saving() { return busy(); },
    get issueId() { return issueId(); },
    openIssue: id => setView("projectRoute", id ? `/i/${id}` : issueList()),
    get milestoneId() { return milestoneFilter(); },
    filterMilestone: id => {
      setView("projectRoute", id ? `${milestoneRoute(id)}/i` : "/i");
      props.showContent();
    },
    get editingMilestone() { return editingMilestone(); },
    editMilestone: id => setView("projectRoute", id ? milestoneRoute(id) : ""),
    save: (plan, operation = "edit") => planning.disabled ? Promise.resolve(false) : save({ ...current()!, plan }, operation),
    agent: props.agent,
    startSession: props.startSession,
  };
  onCleanup(props.request.bindPlan(projectId, planning));
  const insightsVisited = createMemo<boolean>(seen => seen || !planning.issueId && (props.insightsOpen || !!planning.milestoneId), false);
  const loadState = () => <>
    <Show when={loading() || !detailReady() && !problem()}><LoadingPlaceholder label={planning.issueId ? "Loading issue" : "Loading project"} variant="overlay" /></Show>
    <Show when={problem()}>
      <div class="project-problem" role="alert">{problem()}
        <Button class="button text-button" onClick={() => { discard(); void load(); }}>Reload</Button>
      </div>
    </Show>
  </>;
  return <>
    <Show when={(!ready() || !detailReady()) && planning.issueId} fallback={loadState()}>
      <IssueSurface mount={props.issueHost} close={() => planning.openIssue()}>
        {loadState()}
      </IssueSurface>
    </Show>
    <Show when={missingResource() && ready() && !props.editor && !busy()}>
      <div class="project-problem" role="alert">This project link is no longer available.
        <Button class="button text-button" onClick={() => setView("projectRoute", "")}>Back to project</Button>
      </div>
    </Show>
    <Tabs.Content value="Overview" class="project-overview" forceMount={overview()} hidden={props.tab !== "Overview"}>
      {props.intro}
      <input class="project-summary inline-text" id="project-summary" aria-label="Project summary" placeholder={ready() ? "Add a short summary…" : ""} maxLength={280}
        value={draft()?.summary ?? current()?.summary ?? ""} autocomplete="off" enterkeyhint="done"
        disabled={!ready()} onInput={event => editText({ summary: event.currentTarget.value })}
        onBlur={commitText} onKeyDown={event => inlineEditKey(event, discard)} />
      <div class="project-details" aria-busy={loading() || busy()}>
        <Show when={ready()}>
          <PlanResources {...planning} documents={resourceDocuments()}
            openDocument={(doc, trigger) => {
              if (!doc) return props.openDocument(project()!, undefined, writing, trigger);
              documentTrigger = trigger;
              setView("projectRoute", documentRoute(doc.id));
            }}>
            <ProjectProperties value={planning.project} busy={planning.disabled} save={save} />
          </PlanResources>
        </Show>
      </div>
      <Show when={ready()}>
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
    <Show when={insightsVisited() && ready()}>
      <Portal mount={props.insightsHost}>
        <ProjectInsights {...planning} saveProject={save}
          openActivity={() => { setView("projectRoute", "/a"); props.showContent(); }} />
      </Portal>
    </Show>
    <Tabs.Content value="Activity" forceMount={activity()} hidden={props.tab !== "Activity"}>
      <Show when={ready()}><Updates {...planning} /></Show>
    </Tabs.Content>
    <Tabs.Content value="Issues" forceMount hidden={props.tab !== "Issues"}>
      <Issues {...planning} notify={props.notify} navigation={props.navigation} issueHost={props.issueHost} toolbar={props.toolbar}
        active={props.tab === "Issues"} ready={ready() && (!issueId() || detailReady())} />
    </Tabs.Content>
  </>;
}
