import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { FocusSessionLink } from "../../../../src/protocol/focus-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { closeDialog, openDialog, setView, view } from "../../app/state.ts";
import { Modal } from "../../components/modal.tsx";
import { commandId } from "../../shared/command-id.ts";
import { focusDocument, resetFocusCache } from "./document.ts";
import { AllOverview } from "./all-overview.tsx";
import { TaskTree } from "./task-tree.tsx";
import { TaskBar } from "./task-bar.tsx";
import { TaskEditor } from "./task-editor.tsx";
import { TaskComposer } from "./task-composer.tsx";
import { Collaboration } from "./collaboration.tsx";
import { CoordinatorDialog, TaskDialog } from "./dialogs.tsx";
import { DispatchDialog } from "./dispatch-dialog.tsx";
import { LinkSessionDialog } from "./link-session-dialog.tsx";
import { FocusSettingsDialog } from "./preferences-memory.tsx";
import { compareFocusSessions, FocusSessions } from "./sessions.tsx";
import "./focus.css";
import "./focus-detail.css";
import "./focus-workbench.css";
import "./focus-document.css";
import "./focus-collaboration.css";
import "./focus-dialogs.css";

const [confirmDelete, setConfirmDelete] = createSignal<{ taskId: string; revision: number }>();

export function FocusSidebar(props: { actions: () => ApplicationActions; hidden: boolean }) {
  createEffect(() => { if (!view.signedIn) { resetFocusCache(); setConfirmDelete(undefined); } });
  return <div id="focus-tree" class="focus-sidebar-pane" hidden={props.hidden}>
    <Show when={view.page === "focus" && view.signedIn}>
      <FocusSessions><SidebarBody actions={props.actions()} /></FocusSessions>
    </Show>
  </div>;
}

export function FocusAllOverview(props: { actions: () => ApplicationActions; hidden: boolean }) {
  return <Show when={!props.hidden && view.page === "focus" && view.signedIn && !view.focusTaskId}>
    <FocusSessions><AllOverviewBody actions={props.actions()} /></FocusSessions>
  </Show>;
}

export function FocusWorkspaceBar(props: { actions: () => ApplicationActions; hidden: boolean }) {
  return <Show when={!props.hidden && view.page === "focus" && view.signedIn && view.focusTaskId}>
    <FocusSessions><WorkspaceBarBody actions={props.actions()} /></FocusSessions>
  </Show>;
}

export function FocusDetailPanel(props: { actions: () => ApplicationActions; hidden: boolean }) {
  return <Show when={!props.hidden && view.page === "focus" && view.signedIn && view.focusTaskId}>
    <FocusSessions><DetailBody actions={props.actions()} /></FocusSessions>
  </Show>;
}

function SidebarBody(props: { actions: ApplicationActions }) {
  const data = focusDocument(props.actions.focusRequest);
  const [attach, setAttach] = createSignal("");
  const doc = () => data.doc();
  const boundSession = createMemo(() => {
    const c = doc().coordinator;
    return view.spaces.sessions.find(s => s.id === c.sessionId && s.generation === c.generation);
  });
  const coordinatorTone = createMemo(() => {
    const c = doc().coordinator;
    if (!c.enabled) return "paused";
    if (c.lastError) return "blocked";
    if (c.syncing) return "doing";
    return boundSession()?.connected && boundSession()?.machineConnected ? "done" : "decision";
  });
  const coordinatorLabel = createMemo(() => {
    const c = doc().coordinator;
    if (!c.enabled) return "Coordinator off";
    if (c.syncing) return "Syncing…";
    if (c.lastError) return "Sync error";
    return boundSession()?.connected ? boundSession()!.title : "Disconnected";
  });
  const pendingCount = createMemo(() => doc().proposals.filter(p => p.state === "pending").length);
  const unassignedSessions = createMemo(() => {
    const d = doc();
    const linked = new Set(d.links.map(l => l.sessionId));
    return view.spaces.sessions
      .filter(s => s.connected && s.id !== d.coordinator.sessionId && !linked.has(s.id))
      .sort((a, b) => compareFocusSessions(a, b, a.id, b.id));
  });

  function openSession(id: string, eventId?: string) {
    closeDialog("focus-decisions-dialog");
    props.actions.openFocusSession(id, eventId, false);
  }
  function dialog(session = "") { setAttach(session); openDialog("focus-task-dialog"); }

  createEffect(() => { if (data.loaded() && view.focusAttach) { dialog(view.focusAttach); setView("focusAttach", ""); } });
  createEffect(() => { if (!view.dialogs["focus-task-dialog"]) setAttach(""); });
  createEffect(() => {
    if (view.focusTaskId && data.loaded() && !doc().tasks.some(t => t.id === view.focusTaskId)) {
      props.actions.selectFocusTask("");
    }
  });
  onCleanup(() => {
    closeDialog("focus-decisions-dialog");
    closeDialog("focus-task-dialog");
    closeDialog("focus-coordinator-dialog");
    closeDialog("focus-settings-dialog");
    setView("focusAttach", "");
  });

  return <>
    <TaskTree
      doc={doc()}
      loaded={data.loaded()}
      writing={data.writing()}
      error={data.error()}
      selectedTaskId={view.focusTaskId}
      coordinatorTone={coordinatorTone()}
      coordinatorLabel={coordinatorLabel()}
      canSync={Boolean(doc().coordinator.enabled && boundSession()?.connected)}
      pendingCount={pendingCount()}
      unassigned={unassignedSessions()}
      selectTask={id => props.actions.selectFocusTask(id)}
      openSession={id => openSession(id)}
      assignSession={id => dialog(id)}
      create={() => dialog()}
      configure={() => openDialog("focus-coordinator-dialog")}
      sync={() => void data.post("/sync", {})}
      settings={() => openDialog("focus-settings-dialog")}
      openDecisions={() => openDialog("focus-decisions-dialog")}
      refresh={() => void data.refresh()}
      togglePin={() => props.actions.toggleSessionPin()}
    />
    <Show when={view.dialogs["focus-decisions-dialog"] && data.loaded()}>
      <Modal id="focus-decisions-dialog" title="Focus Decisions" class="focus-wide-modal">
        <div class="focus-detail-modal">
          <fieldset disabled={data.writing() || !data.loaded()}>
            <Collaboration taskId="" data={data} open={openSession} />
          </fieldset>
        </div>
      </Modal>
    </Show>
    <Show when={view.dialogs["focus-task-dialog"] && data.loaded()}>
      <TaskDialog data={data} session={attach()} done={() => {}} />
    </Show>
    <Show when={view.dialogs["focus-coordinator-dialog"] && data.loaded()}>
      <CoordinatorDialog data={data} openSession={id => openSession(id)} />
    </Show>
    <Show when={view.dialogs["focus-settings-dialog"] && data.loaded()}>
      <FocusSettingsDialog data={data} openSession={id => openSession(id)} />
    </Show>
  </>;
}

function AllOverviewBody(props: { actions: ApplicationActions }) {
  const data = focusDocument(props.actions.focusRequest);
  const doc = () => data.doc();
  const boundSession = createMemo(() => {
    const c = doc().coordinator;
    return view.spaces.sessions.find(s => s.id === c.sessionId && s.generation === c.generation);
  });
  const unassignedSessions = createMemo(() => {
    const d = doc();
    const linked = new Set(d.links.map(l => l.sessionId));
    return view.spaces.sessions
      .filter(s => s.connected && s.id !== d.coordinator.sessionId && !linked.has(s.id))
      .sort((a, b) => compareFocusSessions(a, b, a.id, b.id));
  });
  return <AllOverview
    data={data}
    canSync={Boolean(doc().coordinator.enabled && boundSession()?.connected)}
    unassigned={unassignedSessions()}
    selectTask={id => props.actions.selectFocusTask(id)}
    openTaskSession={(tid, sid) => {
      setView("focusTaskId", tid);
      props.actions.openFocusSession(sid, undefined, true);
    }}
    openSession={sid => props.actions.openFocusSession(sid, undefined, false)}
    assignSession={sid => setView("focusAttach", sid)}
    createTask={() => openDialog("focus-task-dialog")}
    configureCoordinator={() => openDialog("focus-coordinator-dialog")}
    sync={() => void data.post("/sync", {})}
  />;
}

function WorkspaceBarBody(props: { actions: ApplicationActions }) {
  const data = focusDocument(props.actions.focusRequest);
  const [pendingLinks, setPendingLinks] = createSignal<Array<{ taskId: string; sessionId: string }>>([]);
  const doc = () => data.doc();
  const taskId = () => view.focusTaskId;
  const task = () => doc().tasks.find(t => t.id === taskId());
  const taskLinks = () => doc().links.filter(l => l.taskId === taskId());

  createEffect(() => {
    taskId();
    setConfirmDelete(undefined);
  });

  // If the active session tab is unlinked from this task, return to Overview.
  createEffect(() => {
    if (view.focusTab !== "session" || !taskId() || !data.loaded()) return;
    if (!view.selectedId) { props.actions.setFocusTab("overview"); return; }
    const stillLinked = doc().links.some(l => l.taskId === taskId() && l.sessionId === view.selectedId);
    if (!stillLinked) props.actions.setFocusTab("overview");
  });

  // Auto-link newly launched sessions to this task once registered.
  createEffect(() => {
    const pending = pendingLinks();
    if (!pending.length || !data.loaded() || data.writing()) return;
    const ready = pending.find(item => view.spaces.sessions.some(s => s.id === item.sessionId));
    if (!ready) return;
    setPendingLinks(list => list.filter(x => !(x.taskId === ready.taskId && x.sessionId === ready.sessionId)));
    if (doc().links.some(l => l.taskId === ready.taskId && l.sessionId === ready.sessionId)) return;
    void data.commit([{
      type: "link_session",
      taskId: ready.taskId,
      link: { id: commandId(), sessionId: ready.sessionId },
    }]).then(ok => {
      if (ok && view.focusTaskId === ready.taskId) {
        props.actions.openFocusSession(ready.sessionId, undefined, true);
      }
    });
  });

  onCleanup(() => {
    closeDialog("focus-dispatch-dialog");
    closeDialog("focus-link-session-dialog");
  });

  return <Show when={task()}>{current =>
    <>
      <TaskBar
        doc={doc()}
        task={current()}
        writing={data.writing()}
        onOverview={() => props.actions.setFocusTab("overview")}
        onOpenSession={sid => props.actions.openFocusSession(sid, undefined, true)}
        onNewSession={() => openDialog("focus-dispatch-dialog")}
        onLinkSession={() => openDialog("focus-link-session-dialog")}
        onRequestDelete={() => {
          setConfirmDelete({ taskId: current().id, revision: doc().revision });
          props.actions.setFocusTab("overview");
        }}
      />
      <Show when={view.dialogs["focus-dispatch-dialog"]}>
        <DispatchDialog task={current()} links={taskLinks()}
          initialMode="launch"
          data={data} actions={props.actions}
          onLaunched={(tid, sid) => setPendingLinks(list => [...list, { taskId: tid, sessionId: sid }])} />
      </Show>
      <Show when={view.dialogs["focus-link-session-dialog"]}>
        <LinkSessionDialog task={current()} data={data}
          onLinked={sid => props.actions.openFocusSession(sid, undefined, true)} />
      </Show>
    </>
  }</Show>;
}

function DetailBody(props: { actions: ApplicationActions }) {
  const data = focusDocument(props.actions.focusRequest);
  const doc = () => data.doc();
  const taskId = () => view.focusTaskId;
  const task = () => doc().tasks.find(t => t.id === taskId());
  const taskLinks = () => doc().links.filter(l => l.taskId === taskId());
  const deleteRev = () => {
    const c = confirmDelete();
    return c && c.taskId === taskId() ? c.revision : undefined;
  };

  function openLink(l: FocusSessionLink) {
    props.actions.openFocusSession(l.sessionId, l.evidenceRef?.eventId ?? l.evidenceRef?.messageId, true);
  }
  function openSession(id: string, eventId?: string) {
    props.actions.openFocusSession(id, eventId, true);
  }

  return <Show when={task()}>{current =>
    <section id="focus-detail-panel" class="focus-detail-panel" aria-label="Task overview">
      <div class="focus-detail-scroll">
        <div class="focus-detail-body">
          <fieldset disabled={data.writing() || !data.loaded()}>
            <Show when={taskId()} keyed>{id =>
              <Show when={doc().tasks.find(t => t.id === id)}>{active =>
                <TaskEditor
                  task={active()}
                  data={data}
                  confirmDeleteRevision={deleteRev()}
                  clearConfirmDelete={() => setConfirmDelete(undefined)}
                  openLink={openLink}
                  openSession={openSession}
                  selectTask={next => props.actions.selectFocusTask(next)}
                  onNewSession={() => openDialog("focus-dispatch-dialog")}
                  onLinkSession={() => openDialog("focus-link-session-dialog")}
                  removed={() => props.actions.selectFocusTask("")}
                />
              }</Show>
            }</Show>
          </fieldset>
        </div>
      </div>
      <TaskComposer
        task={current()}
        links={taskLinks()}
        data={data}
        actions={props.actions}
        onSentToSession={sid => props.actions.openFocusSession(sid, undefined, true)}
        onLaunchNew={() => openDialog("focus-dispatch-dialog")}
      />
    </section>
  }</Show>;
}
