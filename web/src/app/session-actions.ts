import type { CommandResult, SessionAnnotations } from "../../../src/protocol.ts";
import type { UIElements } from "../shared/dom.ts";
import type { Request } from "../shared/request.ts";
import { RequestFailure, failureMessage } from "../shared/request.ts";
import { isRecord } from "../shared/guards.ts";
import type { SyncChange } from "../shared/connection.ts";
import type { RuntimeState, SessionTarget, NamedSession, PendingCommand } from "./runtime-state.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import type { createRenderer } from "../features/timeline/renderer.tsx";
import type { ContextTarget, ContextAction } from "./context-types.ts";
import { view, setView, onDialogClose, openDialog, closeDialog } from "./state.ts";
import { validAnnotations, validSession } from "./api.ts";
import { openContextMenu } from "../shared/menu-trigger.ts";
import { markResponseRead, MAX_READ_RESPONSES } from "../domain/response-read-state.ts";
import { SessionRestart } from "../features/sessions/restart.tsx";
import { SessionUserSwitch } from "../features/sessions/user-switch.tsx";
import { TeamsConnection } from "../features/sessions/teams.tsx";
import { openForkDialog } from "../features/sessions/create.tsx";
import { modelCatalogView } from "../features/composer/model-catalog.ts";
import type { InventoryAliases } from "../features/sessions/inventory-aliases.tsx";
import { MessageControls } from "../features/messages/controller.ts";
import { createTargetedSubmit } from "./targeted-commands.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import type { ImageDrafts } from "../features/composer/images.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import { formulaFormats } from "../features/timeline/math-syntax.ts";
import { groupSessionProjects, moveProjectId, moveSessionId } from "../domain/model.ts";
import { animateProjectFlip, animateSessionFlip } from "../features/sessions/project-reorder.ts";
import { projectKey } from "../../../src/protocol/favorites.ts";
interface AnnotationEdit { id: string; mode: "name" | "tags"; snapshot: SessionAnnotations }
interface SessionActionsContext {
  input: InputComposer;
  images: ImageDrafts;
  timeline: TimelineController;
  storeDraft(): void;
  state: RuntimeState;
  aliases: InventoryAliases;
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
  renderTarget: () => void;
  selectSession: (id: string) => void;
  openInspector: (id?: string) => void;
  openSessionFiles: (id: string) => void;
  manualRefresh: (change: SyncChange) => void;
  refreshAccount: (switched?: SessionTarget) => void;
  submitModel: (text: string, target: SessionTarget) => Promise<void>;
  updateCommand: (record: PendingCommand, status: PendingCommand["status"], result?: Partial<CommandResult>) => void;
}

export function createSessionActions(context: SessionActionsContext) {
  const { state, aliases, ui, layout, render, request, confirmedTarget, notice, notify, disconnect, rebuildInventory, renderSessions, renderMachines, renderTarget, selectSession, manualRefresh, openInspector, openSessionFiles, persist } = context;
  let modelTarget: SessionTarget | null = null;
  const sessionRestart = new SessionRestart({ state, request, notify, disconnect, updateCommand: context.updateCommand,
    refresh: () => manualRefresh({ sessions: true, events: true, commands: true }) });
  const teamsConnection = new TeamsConnection({ state, request, disconnect });
  const sessionUserSwitch = new SessionUserSwitch({ state, request, notify, disconnect, updateCommand: context.updateCommand,
    refresh: context.refreshAccount });
  const editSubmission = createTargetedSubmit({ state, request, origin: "message-edit", update: context.updateCommand,
    clearDraft: () => {}, disconnect, refresh: () => manualRefresh({ sessions: true, events: true, commands: true }) });
  const messageControls = new MessageControls({ ...context, editSubmission });
  render.setMessageControls(messageControls);
  let annotationEdit: AnnotationEdit | null = null;
  onDialogClose("annotation-dialog", () => { annotationEdit = null; });

  function setComposerPanel(panel: "" | "model" | "usage") {
    setView("composerPanel", panel);
  }
  function closeComposerPanel() {
    setComposerPanel("");
  }
  function toggleUsage() {
    layout.close();
    setComposerPanel(view.composerPanel === "usage" ? "" : "usage");
  }
  function openModel() {
    if (view.composerPanel === "model") { setComposerPanel(""); return; }
    const session = confirmedTarget();
    if (!session || !view.controls.modelEnabled || !view.controls.canChangeModel) return;
    modelTarget = { id: session.id, generation: session.generation };
    layout.close();
    notice("model-error");
    setComposerPanel("model");
  }

  function applyModel(modelId: string, reasoningEffort?: string | null, contextTier?: "default" | "long_context") {
    const session = confirmedTarget();
    const model = modelId.trim();
    if (!session || !modelTarget || session.id !== modelTarget.id || session.generation !== modelTarget.generation ||
        view.composerPanel !== "model" || !view.controls.canChangeModel || !view.controls.modelEnabled) {
      notice("model-error", "The target or connection changed. Reopen model selection for the current session.");
      return;
    }
    const option = modelCatalogView.binding === `${session.id}\0${session.generation}` ? modelCatalogView.rows.find(item => item.id === model) : undefined;
    if (!option || modelCatalogView.loading || !model || /\s/.test(model)) {
      notice("model-error", "Refresh the model list and select an available model."); return;
    }
    if (reasoningEffort !== undefined) {
      if (!option?.supportedReasoningEfforts?.length || reasoningEffort !== null && !option.supportedReasoningEfforts.includes(reasoningEffort)) {
        notice("model-error", "Choose a reasoning effort advertised by this model."); return;
      }
    }
    const effort = reasoningEffort === null ? " --reasoning-default" : reasoningEffort === undefined ? "" : ` --reasoning ${reasoningEffort}`;
    if (contextTier !== undefined && !option.contextTiers?.some(tier => tier.id === contextTier)) {
      notice("model-error", "Choose a context length advertised by this model."); return;
    }
    void context.submitModel(`/model ${model}${effort}${contextTier === undefined ? "" : ` --context ${contextTier}`}`, modelTarget);
    setComposerPanel("");
    ui.message.focus({ preventScroll: true });
    layout.resizeComposer();
  }

  function editSession(id: string, mode: "name" | "tags") {
    const session = state.sessions.find(item => item.id === id);
    if (!state.authenticated || !session) { notify("This session is no longer available."); return; }
    annotationEdit = { id, mode, snapshot: state.annotations[id] ?? { name: "", tags: [], revision: 0 } };
    layout.close();
    setView("editor", { mode, title: session.nativeTitle, busy: false, conflict: false });
    notice("annotation-error");
    openDialog("annotation-dialog");
    ui["session-name"].value = annotationEdit.snapshot.name;
    ui["session-tags"].value = annotationEdit.snapshot.tags.join(", ");
  }

  async function saveAnnotations(event: Event) {
    event.preventDefault();
    const edit = annotationEdit;
    if (!edit || view.editor.busy || view.editor.conflict) return;
    const value = {
      ...edit.snapshot,
      name: edit.mode === "name" ? ui["session-name"].value.trim() : edit.snapshot.name,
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
      const result = await request(`/api/sessions/${encodeURIComponent(edit.id)}/annotations`, { method: "PUT", body: value });
      if (!isRecord(result) || !validAnnotations(result.annotations)) throw new RequestFailure("protocol");
      if (annotationEdit !== edit) return;
      state.annotations = { ...state.annotations, [edit.id]: result.annotations };
      rebuildInventory();
      renderSessions(); renderMachines(); renderTarget();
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
      if (!validAnnotations(value) || !Array.isArray(result.sessions) || !result.sessions.some((session: unknown) => validSession(session) && session.id === edit.id && session.adapter === "extension")) throw new RequestFailure("protocol");
      edit.snapshot = value;
      ui["session-name"].value = value.name;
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
    const selection = getSelection();
    if (target && selection?.rangeCount && !selection.isCollapsed && selection.containsNode(target, true)) {
      const ranges = Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange());
      base.selection = () => ranges.map(range => range.toString()).join("");
    }
    const sessionNode = target?.closest<HTMLElement>("[data-session-id]");
    if (sessionNode) {
      const session = state.sessions.find(item => item.id === sessionNode.dataset.sessionId);
      if (session) {
        let canMoveUp = false, canMoveDown = false, starred = false;
        const card = sessionNode.closest<HTMLElement>(".session-card");
        if (card) {
          starred = card.dataset.starred === "true";
          const sibling = (node: Element | null | undefined) => node?.querySelector<HTMLElement>(".session-card")?.dataset.starred === String(starred);
          canMoveUp = view.registry.sort === "manual" && sibling(card.parentElement?.previousElementSibling);
          canMoveDown = view.registry.sort === "manual" && sibling(card.parentElement?.nextElementSibling);
        }
        return { ...base, kind: "session", id: session.id, generation: session.generation,
          cwd: session.cwd, machineId: session.machineId, starred, canMoveUp, canMoveDown,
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
      const text = render.messageFor(message);
      const entry = render.messageTarget(message);
      const code = target?.closest(".code-block pre");
      if (text !== null) return { ...base, kind: "message", text, code: code ? () => code.textContent : undefined, formula: render.formulaFor(target),
        ...(entry && state.selection?.id === entry.sessionId ? { target: { ...state.selection, ...entry } } : {}) };
    }
    const tool = target?.closest<HTMLElement>(".tool-call");
    if (tool) return { ...base, kind: "tool", key: tool.dataset.entryKey, text: tool.querySelector(".tool-name")?.textContent, revision: state.revision };
    return null;
  }

  function contextAction(action: ContextAction, context: ContextTarget) {
    if (!state.authenticated || context.epoch !== state.epoch) return;
    const format = formulaFormats.find(format => action === `copy-formula-${format}`);
    if (format && context.kind === "message" && context.formula) { void render.copyFormula(context.formula, format); return; }
    if ((action === "edit-message" || action === "withdraw-message") && context.kind === "message" && context.target) {
      messageControls.openHistory(context.target, action === "edit-message"); return;
    }
    if ((action === "copy-message" || action === "copy-tool") && (context.kind === "message" || context.kind === "tool")) void render.copy(context.text);
    else if (action === "copy-code" && context.kind === "message") void render.copy(context.code?.());
    else if (action === "copy-selection") void render.copy(context.selection?.());
    else if (action === "copy-id" && context.kind === "session") void render.copy(context.id, "Session ID copied");
    else if (action === "copy-path" && (context.kind === "session" || context.kind === "project")) void render.copy(context.cwd, "Workspace path copied");
    else if (action === "project-alias" && context.kind === "project") {
      aliases.open({ kind: "project", machineId: context.machineId, cwd: context.cwd }, context.cwd);
    }
    else if ((action === "project-move-up" || action === "project-move-down") && context.kind === "project") {
      if (view.registry.sort !== "manual") return;
      const visible = [...groupSessionProjects(view.registry.sessions, view.projectOrder, view.sessionOrder).keys()];
      const id = projectKey(context.machineId, context.cwd);
      const next = moveProjectId(visible, view.projectOrder, id, action === "project-move-up" ? -1 : 1);
      animateProjectFlip(document.getElementById("session-list"), () => setView("projectOrder", next));
      persist();
    }
    else if ((action === "session-move-up" || action === "session-move-down") && context.kind === "session" && context.machineId) {
      if (view.registry.sort !== "manual") return;
      const pid = projectKey(context.machineId, context.cwd);
      const group = groupSessionProjects(view.registry.sessions, view.projectOrder, view.sessionOrder).get(pid);
      const row = group?.sessions.find(item => item.id === context.id);
      if (!group || !row) return;
      const bucket = group.sessions.filter(item => Boolean(item.starred) === Boolean(row.starred)).map(item => item.id);
      const next = moveSessionId(bucket, view.sessionOrder, context.id, action === "session-move-up" ? -1 : 1);
      const container = document.querySelector<HTMLElement>(`.project-group[data-project-key="${CSS.escape(pid)}"] > .project-sessions`);
      animateSessionFlip(container, () => setView("sessionOrder", next));
      persist();
    }
    else if (action === "machine-alias" && (context.kind === "project" || context.kind === "machine")) {
      aliases.open({ kind: "machine", machineId: context.machineId }, state.inventory.machineById.get(context.machineId)?.hostname || context.machineId);
    }
    else if ((action === "rename" || action === "tags") && context.kind === "session") editSession(context.id, action === "rename" ? "name" : "tags");
    else if (action === "open" && context.kind === "session") selectSession(context.id);
    else if (action === "files" && context.kind === "session") openSessionFiles(context.id);
    else if (action === "info" && context.kind === "session") openInspector(context.id);
    else if (action === "switch-user" && context.kind === "session") sessionUserSwitch.open(context);
    else if (action === "restart" && context.kind === "session") sessionRestart.open(context);
    else if (action === "close" && context.kind === "session") void sessionRestart.close(context);
    else if (action === "fork" && context.kind === "session") {
      const session = state.sessions.find(item => item.id === context.id && item.generation === context.generation);
      if (!session?.connected || session.adapter !== "extension" || !state.online) { notify("The source session disconnected or changed."); return; }
      openForkDialog({ sessionId: session.id, generation: session.generation, machineId: session.machineId, cwd: session.cwd, title: session.title });
    }
    else if (action === "teams" && context.kind === "session") teamsConnection.open(context);
    else if ((action === "mark-read" || action === "mark-unread") && context.kind === "session") {
      const session = state.sessions.find(item => item.id === context.id);
      if (!session) return;
      state.manualUnread.delete(session.id);
      if (action === "mark-unread") {
        state.manualUnread.add(session.id);
        while (state.manualUnread.size > MAX_READ_RESPONSES) state.manualUnread.delete(state.manualUnread.values().next().value!);
      } else markResponseRead(session, state.readResponses);
      rebuildInventory(); renderSessions(); renderMachines(); renderTarget();
      persist();
    }
    else if (action === "tool-details" && context.kind === "tool") {
      const trigger = context.key && context.revision === state.revision && document.querySelector<HTMLButtonElement>(`[data-entry-key="${CSS.escape(context.key)}"] .tool-badge`);
      if (trigger) trigger.click();
      else notify("This tool is no longer in the current view.");
    }

  }

  function showSelectedMenu(anchor: HTMLElement) {
    if (!state.selection) return;
    anchor.dataset.sessionId = state.selection.id;
    openContextMenu(anchor);
  }

  return { messageControls, teamsConnection, sessionRestart, sessionUserSwitch, openModel, toggleUsage, closeComposerPanel, applyModel, saveAnnotations, reloadAnnotations, contextFor, contextAction, showSelectedMenu };
}
