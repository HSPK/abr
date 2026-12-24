import type { CommandResult, SessionAnnotations } from "../../../src/protocol.ts";
import { isNativeAdapter } from "../domain/model.ts";
import type { UIElements } from "../shared/dom.ts";
import type { Request } from "../shared/request.ts";
import { RequestFailure, failureMessage } from "../shared/request.ts";
import { isRecord } from "../shared/guards.ts";
import { shortId } from "../shared/short-id.ts";
import type { SyncChange } from "../shared/connection.ts";
import { selectPromptModel, type RuntimeState, type SessionTarget, type NamedSession, type PendingCommand } from "./runtime-state.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import type { createRenderer } from "../features/timeline/renderer.tsx";
import type { ContextTarget, ContextAction } from "./context-types.ts";
import { view, setView, onDialogClose, openDialog, closeDialog, isConversationPage, allowHistoryChange } from "./state.ts";
import { validAnnotations, validSession } from "./api.ts";
import { openContextMenu } from "../shared/menu-trigger.ts";
import { shouldFocusMenuInput } from "../shared/menu-pointer.ts";
import { SessionRestart } from "../features/sessions/restart.ts";
import { SessionCreations } from "../features/sessions/creating.ts";
import { SessionUserSwitch } from "../features/sessions/user-switch.tsx";
import { TeamsConnection } from "../features/sessions/teams.tsx";
import { openForkDialog } from "../features/sessions/create.tsx";
import { modelCatalogView } from "../features/composer/model-catalog.ts";
import { setRenaming, type InventoryAliases } from "../features/sessions/inventory-aliases.tsx";
import { MessageControls } from "../features/messages/controller.ts";
import { createTargetedSubmit } from "./targeted-commands.ts";
import { createIssueAgent } from "./issue-agent.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import { formulaFormats } from "../features/timeline/math-syntax.ts";
import type { MessagePin } from "../features/timeline/message-pins.ts";
import { groupSessionProjects, moveProjectId, moveSessionId } from "../domain/model.ts";
import { sidebarProjects } from "../features/sessions/sidebar-projects.ts";
import { activeDraft, modelCommand, setDraftSettings } from "../features/sessions/conversation-drafts.ts";
import { issueFromMessage } from "../features/projects/session-issues.tsx";
import { animateProjectFlip, animateSessionFlip } from "../shared/inventory-reorder.ts";
import { projectKey, type FavoriteTarget } from "../../../src/protocol/favorites.ts";
import type { ProjectColorMutation } from "../../../src/protocol/project-colors.ts";
interface AnnotationEdit { id: string; mode: "name" | "tags"; snapshot: SessionAnnotations }
interface SessionActionsContext {
  input: InputComposer;
  timeline: TimelineController;
  storeDraft(): void;
  closeSidebar(): void;
  state: RuntimeState;
  setRead(target: SessionTarget, manualUnread: boolean, automatic?: boolean): void;
  aliases: InventoryAliases;
  setProjectColor(input: ProjectColorMutation): Promise<void>;
  setMessagePinned(pin: MessagePin, pinned: boolean): void;
  setStarred(target: FavoriteTarget, starred: boolean): Promise<void>;
  ui: UIElements;
  layout: WorkspaceLayout;
  render: ReturnType<typeof createRenderer>;
  request: Request;
  confirmedTarget: () => NamedSession | null;
  notice: (id: string, message?: string) => void;
  notify: (message: string) => void;
  disconnect: (message?: string) => void;
  rebuildInventory: () => void;
  persist: () => void;
  renderSessions: () => void;
  renderMachines: () => void;
  renderTarget: (inputConfigured?: boolean) => void;
  selectSession: (id: string) => void;
  selectEmbedded(id: string, restored?: SessionTarget): void;
  refreshEmbedded(): void;
  openInspector: (id?: string) => void;
  openSessionFiles: (id: string) => void;
  manualRefresh: (change: SyncChange) => void;
  syncLifecycle: () => void;
  restartChanged: () => void;
  refreshAccount: (switched?: SessionTarget) => void;
  submitModel: (text: string, target: SessionTarget) => Promise<void>;
  updateCommand: (record: PendingCommand, status: PendingCommand["status"], result?: Partial<CommandResult>) => void;
}

export function createSessionActions(context: SessionActionsContext) {
  const { state, aliases, ui, layout, render, request, confirmedTarget, notice, notify, disconnect, rebuildInventory, renderSessions, renderMachines, renderTarget, selectSession, manualRefresh, openInspector, openSessionFiles, setStarred, setProjectColor, setMessagePinned, persist } = context;
  let modelTarget: SessionTarget | null = null;
  function closeSelection(target: SessionTarget) {
    if (state.selection?.id !== target.id || state.selection.generation !== target.generation) return;
    context.storeDraft();
    const revision = ++state.revision;
    state.selection = null; state.inputVersion++; state.feedbackCommandId = null;
    ui.message.value = ""; context.timeline.clear(); setComposerPanel("");
    renderTarget(); persist();
    return () => {
      if (!state.selection && state.revision === revision && isConversationPage(state.page) &&
          state.sessions.some(s => s.id === target.id && s.generation === target.generation)) selectSession(target.id);
    };
  }
  const editSubmission = createTargetedSubmit({ state, request, update: context.updateCommand,
    disconnect, refresh: () => manualRefresh({ sessions: true, events: true, commands: true }) });
  const issueAgent = createIssueAgent({ state, timeline: context.timeline,
    select: context.selectEmbedded, refresh: context.refreshEmbedded });
  const sessionCreations = new SessionCreations({ state, release: closeSelection, closeSidebar: context.closeSidebar, renderSessions, selectSession,
    projectAlias: (machineId, cwd) => aliases.name({ kind: "project", machineId, cwd }),
    markUnread: target => context.setRead(target, true), showDraft: text => { ui.message.value = text; renderTarget(); layout.resizeComposer(); } });
  const sessionRestart = new SessionRestart({ state, request, notify, disconnect, updateCommand: context.updateCommand,
    refresh: context.syncLifecycle, renderSessions, restartChanged: context.restartChanged, closeSelection });
  const teamsConnection = new TeamsConnection({ state, request, disconnect, notify });
  const sessionUserSwitch = new SessionUserSwitch({ state, request, notify, disconnect, updateCommand: context.updateCommand,
    refresh: context.refreshAccount });
  const messageControls = new MessageControls({ ...context, editSubmission });
  render.setMessageControls(messageControls);
  let annotationEdit: AnnotationEdit | null = null;
  onDialogClose("annotation-dialog", () => { annotationEdit = null; });

  function setComposerPanel(panel: "" | "mode" | "model" | "usage") {
    setView("composerPanel", panel);
  }
  function closeComposerPanel() {
    setComposerPanel("");
  }
  function toggleUsage() {
    layout.close();
    setComposerPanel(view.composerPanel === "usage" ? "" : "usage");
  }
  function openMode() {
    if (view.composerPanel === "mode") { setComposerPanel(""); return; }
    const session = confirmedTarget() ?? activeDraft();
    if (!session || !view.controls.modelEnabled || !view.controls.canChangeMode) return;
    modelTarget = { id: session.id, generation: session.generation };
    layout.close();
    setComposerPanel("mode");
  }
  function applyMode(mode: "interactive" | "plan" | "autopilot") {
    const session = confirmedTarget() ?? activeDraft();
    if (!session || !modelTarget || session.id !== modelTarget.id || session.generation !== modelTarget.generation ||
        view.composerPanel !== "mode" || !view.controls.canChangeMode || !view.controls.modelEnabled) {
      setComposerPanel("");
      return;
    }
    if (session === activeDraft()) {
      setDraftSettings({ agentMode: mode === "interactive" ? undefined : mode });
      renderTarget();
    } else if (mode !== session.agentMode) void context.submitModel(`/mode ${mode}`, modelTarget);
    setComposerPanel("");
    if (shouldFocusMenuInput()) ui.message.focus({ preventScroll: true });
    layout.resizeComposer();
  }
  function openModel() {
    if (view.composerPanel === "model") { setComposerPanel(""); return; }
    const session = confirmedTarget() ?? activeDraft();
    if (!session || !view.controls.modelEnabled || !view.controls.canChangeModel) return;
    modelTarget = { id: session.id, generation: session.generation };
    layout.close();
    notice("model-error");
    setComposerPanel("model");
  }

  function applyModel(modelId: string, reasoningEffort?: string | null, contextTier?: "default" | "long_context") {
    const confirmed = confirmedTarget(), session = confirmed ?? activeDraft();
    const model = modelId.trim();
    if (!session || !modelTarget || session.id !== modelTarget.id || session.generation !== modelTarget.generation ||
        view.composerPanel !== "model" || !view.controls.canChangeModel || !view.controls.modelEnabled) {
      notice("model-error", "The target or connection changed. Reopen model selection for the current session.");
      return;
    }
    const local = !confirmed;
    const option = local || modelCatalogView.binding === `${session.id}\0${session.generation}` ? modelCatalogView.rows.find(item => item.id === model) : undefined;
    if (!option || modelCatalogView.loading || !model || /\s/.test(model)) {
      notice("model-error", "Reopen the picker and select an available model."); return;
    }
    if (reasoningEffort !== undefined) {
      if (!option?.supportedReasoningEfforts?.length || reasoningEffort !== null && !option.supportedReasoningEfforts.includes(reasoningEffort)) {
        notice("model-error", "Choose a reasoning effort advertised by this model."); return;
      }
    }
    if (contextTier !== undefined && !option.contextTiers?.some(tier => tier.id === contextTier)) {
      notice("model-error", "Choose a context length advertised by this model."); return;
    }
    const command = modelCommand(model, reasoningEffort, contextTier);
    if (local) {
      setDraftSettings({ selection: { option, command, reasoningEffort: reasoningEffort ?? undefined, contextTier } });
      renderTarget();
    } else if (confirmed?.capabilities.input?.promptModel) {
      selectPromptModel(state, modelTarget, { id: model,
        effort: reasoningEffort === null && model !== confirmed.model ? undefined : reasoningEffort, tier: contextTier }, option.name);
      renderTarget();
    } else void context.submitModel(command, modelTarget);
    setComposerPanel("");
    if (shouldFocusMenuInput()) ui.message.focus({ preventScroll: true });
    layout.resizeComposer();
  }

  function annotationSnapshot(id: string): SessionAnnotations {
    return state.annotations[id] ?? { name: "", tags: [], revision: 0 };
  }
  async function writeAnnotations(id: string, value: SessionAnnotations) {
    const result = await request(`/api/sessions/${encodeURIComponent(id)}/annotations`, { method: "PUT", body: value });
    if (!isRecord(result) || !validAnnotations(result.annotations) || result.annotations.revision !== value.revision + 1) {
      throw new RequestFailure("protocol");
    }
    if (annotationSnapshot(id).revision >= result.annotations.revision) return;
    state.annotations = { ...state.annotations, [id]: result.annotations };
    rebuildInventory();
    renderSessions(); renderMachines(); renderTarget();
  }
  function beginTitleEdit(id: string) {
    const session = confirmedTarget();
    if (!state.authenticated || session?.id !== id) return;
    const snapshot = annotationSnapshot(id), epoch = state.epoch;
    return async (name: string) => {
      if (!state.authenticated || state.epoch !== epoch) return;
      const value = { ...snapshot, name: name === session.nativeTitle ? "" : name };
      if (value.name === snapshot.name) return;
      if (!validAnnotations(value)) { notice("session-title-error", "Use a session name up to 128 characters without control characters."); return; }
      try {
        await writeAnnotations(id, value);
      } catch (error) {
        if (state.epoch !== epoch || error instanceof RequestFailure && error.kind === "cancelled") return;
        if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
        notify(error instanceof RequestFailure && error.status === 409
          ? "Session details changed elsewhere. Check the latest title before editing again."
          : `Could not confirm the new session name. ${failureMessage(error)}`);
        manualRefresh({ sessions: true });
      }
    };
  }

  function editSession(id: string, mode: "name" | "tags") {
    const session = state.sessions.find(item => item.id === id);
    if (!state.authenticated || !session) return;
    annotationEdit = { id, mode, snapshot: annotationSnapshot(id) };
    layout.close();
    setView("editor", { mode, title: session.nativeTitle, busy: false, conflict: false });
    notice("annotation-error");
    openDialog("annotation-dialog");
    ui["session-name"].value = annotationEdit.snapshot.name || session.nativeTitle;
    ui["session-tags"].value = annotationEdit.snapshot.tags.join(", ");
  }

  async function saveAnnotations(event: Event) {
    event.preventDefault();
    const edit = annotationEdit;
    if (!edit || view.editor.busy || view.editor.conflict) return;
    const name = ui["session-name"].value.trim();
    const value = {
      ...edit.snapshot,
      name: edit.mode === "name" ? (name === view.editor.title ? "" : name) : edit.snapshot.name,
      tags: edit.mode === "tags" ? ui["session-tags"].value.split(",").map(tag => tag.trim()).filter(Boolean) : edit.snapshot.tags,
      revision: edit.snapshot.revision,
    };
    if (!validAnnotations(value) || new Set(value.tags.map(tag => tag.toLowerCase())).size !== value.tags.length) {
      notice("annotation-error", "Use a name up to 128 characters and up to 8 unique tags, each at most 32 characters.");
      return;
    }
    setView("editor", "busy", true);
    notice("annotation-error");
    try {
      await writeAnnotations(edit.id, value);
      if (annotationEdit !== edit) return;
      closeDialog("annotation-dialog");
    } catch (error) {
      if (annotationEdit !== edit || error instanceof RequestFailure && error.kind === "cancelled") return;
      if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
      const conflict = error instanceof RequestFailure && (error.status === 409 || error.kind === "network" || error.status >= 500);
      setView("editor", "conflict", conflict);
      notice("annotation-error", conflict ? "The latest values could not be confirmed. Reload them before saving again." : failureMessage(error));
    } finally { if (annotationEdit === edit) setView("editor", "busy", false); }
  }

  async function reloadAnnotations() {
    const edit = annotationEdit;
    if (!edit || view.editor.busy) return;
    setView("editor", "busy", true);
    try {
      const result = await request("/api/sessions");
      if (annotationEdit !== edit) return;
      if (!isRecord(result)) throw new RequestFailure("protocol");
      const annotations = result.annotations ?? {};
      if (!isRecord(annotations)) throw new RequestFailure("protocol");
      const value = annotations[edit.id] ?? { name: "", tags: [], revision: 0 };
      const session = Array.isArray(result.sessions) && result.sessions.find(item => item?.id === edit.id);
      if (!validAnnotations(value) || !validSession(session) || !isNativeAdapter(session.adapter)) throw new RequestFailure("protocol");
      edit.snapshot = value;
      setView("editor", "title", session.title);
      ui["session-name"].value = value.name || session.title;
      ui["session-tags"].value = value.tags.join(", ");
      setView("editor", "conflict", false);
      notice("annotation-error");
    } catch (error) {
      if (annotationEdit !== edit || error instanceof RequestFailure && error.kind === "cancelled") return;
      if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
      else notice("annotation-error", failureMessage(error));
    } finally { if (annotationEdit === edit) setView("editor", "busy", false); }
  }

  function contextFor(target: Element | null): ContextTarget | null {
    const base: { epoch: number; selection?: () => string } = { epoch: state.epoch };
    const heading = target?.closest(".group-toggle")?.id;
    for (const name of ["sessions", "machines", "connections"] as const) {
      if (heading === `${name}-tab` && view.sidebarGroups[name]) return { ...base, kind: "group", name };
    }
    const selection = getSelection();
    if (target && selection?.rangeCount && !selection.isCollapsed && selection.containsNode(target, true)) {
      const ranges = Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange());
      base.selection = () => ranges.map(range => range.toString()).join("");
    }
    if (target?.closest("[data-creating-id]")) return null;
    const sessionNode = target?.closest<HTMLElement>("[data-session-id]");
    if (sessionNode) {
      const session = state.sessions.find(item => item.id === sessionNode.dataset.sessionId);
      if (session) {
        const starred = Boolean(session.starred);
        let canMoveUp = false, canMoveDown = false;
        const card = sessionNode.closest<HTMLElement>(".session-card");
        if (card) {
          const sibling = (node: Element | null | undefined) => node?.querySelector<HTMLElement>(".session-card")?.dataset.starred === String(starred);
          canMoveUp = view.registry.sort === "manual" && sibling(card.parentElement?.previousElementSibling);
          canMoveDown = view.registry.sort === "manual" && sibling(card.parentElement?.nextElementSibling);
        }
        return { ...base, kind: "session", id: session.id, generation: session.generation,
          cwd: session.cwd, machineId: session.machineId, inProject: Boolean(card?.closest("#project-page")), starred, canMoveUp, canMoveDown,
          unread: session.unread, restart: sessionRestart.available(session), close: sessionRestart.available(session, "exit"),
          switchUser: sessionUserSwitch.available(session),
          fork: state.authenticated && state.online && session.connected && session.adapter === "extension",
          teams: teamsConnection.available(session), teamsConnected: teamsConnection.isTarget(session) };
      }
    }
    const project = target?.closest<HTMLElement>(".project-group");
    if (project?.dataset.machineId && project.dataset.project !== undefined) {
      return { ...base, kind: "project", cwd: project.dataset.project, machineId: project.dataset.machineId,
        canMoveUp: view.registry.sort === "manual" && Boolean(project.previousElementSibling?.matches(".project-group")),
        canMoveDown: view.registry.sort === "manual" && Boolean(project.nextElementSibling?.matches(".project-group")) };
    }
    const machine = target?.closest<HTMLElement>(".machine-row");
    if (machine?.dataset.machineId) return { ...base, kind: "machine", machineId: machine.dataset.machineId };
    const message = target?.closest<HTMLElement>(".event");
    if (message) {
      const content = render.messageFor(message);
      const source = content && state.sessions.find(item => item.id === content.sessionId && item.id === state.selection?.id &&
        item.generation === state.selection.generation && item.cwd);
      const entry = messageControls.historyLocked ? undefined : render.messageTarget(message);
      const code = target?.closest(".code-block pre");
      if (content) return { ...base, kind: "message", text: content.text, code: code ? () => code.textContent : undefined, formula: render.formulaFor(target),
        ...(content.sequence && content.sessionId === state.selection?.id && message.closest("#events")
          ? { id: `${shortId(content.sessionId)}/${content.sequence}`,
              pin: { sessionId: content.sessionId, eventId: content.eventId, sequence: content.sequence } } : {}),
        ...(source && content.text.trim() ? { source: { id: source.id, generation: source.generation, cwd: source.cwd, machineId: source.machineId } } : {}),
        ...(entry && state.selection?.id === entry.sessionId ? { target: { ...state.selection, ...entry } } : {}) };
    }
    const tool = target?.closest<HTMLElement>(".tool-call");
    if (tool) return { ...base, kind: "tool", key: tool.dataset.entryKey, text: tool.querySelector(".tool-name")?.textContent, revision: state.revision };
    return null;
  }

  function markSessionRead(target: SessionTarget, automatic = false) { context.setRead(target, false, automatic); }
  function markSessionUnread(target: SessionTarget) { context.setRead(target, true); }

  function contextAction(action: ContextAction, context: ContextTarget) {
    if (!state.authenticated || context.epoch !== state.epoch) return;
    if (context.kind === "group") {
      if (!view.sidebarGroups[context.name]) return;
      if (action === "search-group") document.querySelector<HTMLInputElement>(`#${context.name}-group input[type=search]`)?.focus();
      if (action === "filter-machines" && context.name === "machines") setView("machine", "filtersOpen", open => !open);
      if (action === "reload-connections" && context.name === "connections" && !teamsConnection.panel.view.loading) void teamsConnection.panel.refresh();
      return;
    }
    if (typeof action === "object") {
      if (context.kind === "project") void setProjectColor({ machineId: context.machineId, cwd: context.cwd, color: action.folderColor });
      return;
    }
    const format = formulaFormats.find(format => action === `copy-formula-${format}`);
    if ((action === "pin-message" || action === "unpin-message") && context.kind === "message" && context.pin) {
      if (context.pin.sessionId === state.selection?.id) setMessagePinned(context.pin, action === "pin-message");
      return;
    }
    if (action === "create-issue" && context.kind === "message" && context.source) {
      issueFromMessage(context.source, context.selection?.().trim() || context.text);
      return;
    }
    if (format && context.kind === "message" && context.formula) return render.copyFormula(context.formula, format);
    if ((action === "edit-message" || action === "withdraw-message") && context.kind === "message" && context.target) {
      messageControls.openHistory(context.target, action === "edit-message"); return;
    }
    if ((action === "copy-message" || action === "copy-tool") && (context.kind === "message" || context.kind === "tool")) return render.copy(context.text);
    else if (action === "copy-link" && context.kind === "message" && context.id) return render.copy(`${location.origin}/s/${context.id}`);
    else if (action === "copy-code" && context.kind === "message") return render.copy(context.code?.());
    else if (action === "copy-selection") return render.copy(context.selection?.());
    else if (action === "copy-id" && context.kind === "session") return render.copy(shortId(context.id));
    else if (action === "copy-id" && context.kind === "message" && context.id) return render.copy(context.id);
    else if (action === "copy-path" && (context.kind === "session" || context.kind === "project")) return render.copy(context.cwd);
    else if (action === "project-alias" && context.kind === "project") {
      const id = projectKey(context.machineId, context.cwd);
      if (sidebarProjects().has(id)) setRenaming({ kind: "project", id, controller: aliases });
    }
    else if ((action === "project-move-up" || action === "project-move-down") && context.kind === "project") {
      if (view.registry.sort !== "manual") return;
      const visible = [...sidebarProjects().keys()];
      const id = projectKey(context.machineId, context.cwd);
      const next = moveProjectId(visible, view.projectOrder, id, action === "project-move-up" ? -1 : 1);
      animateProjectFlip(document.getElementById("session-list"), () => setView("projectOrder", next));
      persist();
    }
    else if ((action === "session-move-up" || action === "session-move-down") && context.kind === "session" && context.machineId) {
      if (view.registry.sort !== "manual") return;
      const pid = projectKey(context.machineId, context.cwd);
      const group = groupSessionProjects(context.inProject ? view.projectSessions : view.registry.sessions, view.projectOrder, view.sessionOrder).get(pid);
      const row = group?.sessions.find(item => item.id === context.id);
      if (!group || !row) return;
      const bucket = group.sessions.filter(item => Boolean(item.starred) === Boolean(row.starred)).map(item => item.id);
      const next = moveSessionId(bucket, view.sessionOrder, context.id, action === "session-move-up" ? -1 : 1);
      const container = document.querySelector<HTMLElement>(`${context.inProject ? "#project-page" : "#session-list"} .project-group[data-project-key="${CSS.escape(pid)}"] > .project-sessions`);
      animateSessionFlip(container, () => setView("sessionOrder", next));
      persist();
    }
    else if (action === "machine-alias" && context.kind === "machine") {
      if (view.machine.rows.some(row => row.id === context.machineId)) {
        setRenaming({ kind: "machine", id: context.machineId, controller: aliases });
      }
    }
    else if ((action === "rename" || action === "tags") && context.kind === "session") editSession(context.id, action === "rename" ? "name" : "tags");
    else if ((action === "open" || action === "files") && context.kind === "session") {
      if (state.page === "project" && !allowHistoryChange()) return;
      if (action === "files") openSessionFiles(context.id);
      else selectSession(context.id);
    }
    else if (action === "info" && context.kind === "session") openInspector(context.id);
    else if (action === "switch-user" && context.kind === "session") sessionUserSwitch.open(context);
    else if (action === "restart" && context.kind === "session") void sessionRestart.restart(context);
    else if (action === "close" && context.kind === "session") void sessionRestart.close(context);
    else if (action === "fork" && context.kind === "session") {
      const session = state.sessions.find(item => item.id === context.id && item.generation === context.generation);
      if (!session?.connected || session.adapter !== "extension" || !state.online) return;
      openForkDialog({ sessionId: session.id, generation: session.generation, machineId: session.machineId, cwd: session.cwd, title: session.title });
    }
    else if (action === "teams" && context.kind === "session") teamsConnection.open(context);
    else if ((action === "star" || action === "unstar") && context.kind === "session") {
      void setStarred({ kind: "session", sessionId: context.id }, action === "star");
    }
    else if (action === "mark-read" && context.kind === "session") markSessionRead(context);
    else if (action === "mark-unread" && context.kind === "session") markSessionUnread(context);
    else if (action === "tool-details" && context.kind === "tool") {
      const trigger = context.key && context.revision === state.revision && document.querySelector<HTMLButtonElement>(`[data-entry-key="${CSS.escape(context.key)}"] .tool-badge`);
      if (trigger) trigger.click();
    }

  }

  function showSelectedMenu(anchor: HTMLElement) {
    if (!state.selection) return;
    anchor.dataset.sessionId = state.selection.id;
    const button = anchor.getBoundingClientRect();
    const header = anchor.closest(".conversation-heading")?.getBoundingClientRect();
    openContextMenu(anchor, { x: button.right, y: header?.bottom ?? button.bottom });
  }

  return { closeSelection, messageControls, teamsConnection, issueAgent, sessionCreations, sessionRestart, sessionUserSwitch, openMode, openModel, toggleUsage, closeComposerPanel, applyMode, applyModel, beginTitleEdit, saveAnnotations, reloadAnnotations, contextFor, contextAction, showSelectedMenu, markSessionRead };
}
