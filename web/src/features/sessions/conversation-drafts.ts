import { batch, createEffect, on, onCleanup } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import { sessionKey, type AgentMode } from "../../../../src/protocol.ts";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { launchProject, pendingSessionTitle } from "../../../../src/protocol/session-names.ts";
import type { HerdrTarget, SessionLauncherKind } from "../../../../src/protocol/machine-workspace-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { draftKey, MAX_PENDING_COMMANDS, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import { notice, setView, view, type ModelOption } from "../../app/state.ts";
import { postCommand, readCommandReceipt } from "../../app/command-response.ts";
import { normalizeAbsolutePath } from "../../shared/absolute-path.ts";
import { commandId } from "../../shared/command-id.ts";
import { RequestFailure, type Request } from "../../shared/request.ts";
import { inputModes, type InputComposer } from "../composer/controller.ts";
import { machineError } from "../machines/types.ts";

interface Destination { machineId: string; cwd: string }
interface ConversationDraft extends Destination, SessionTarget {
  queued?: boolean;
  agentMode?: AgentMode;
  selection?: { option: ModelOption; command: string; reasoningEffort?: string; contextTier?: "default" | "long_context" };
  launcher?: SessionLauncherKind;
  text: string;
  hasText: boolean;
  busy: boolean;
  error: string;
  uncertain: boolean;
}
interface Context extends Pick<ApplicationActions, "images" | "aliases" | "machineRequest" | "notify" | "selectSession"> {
  state: RuntimeState;
  request: Request;
  input: InputComposer;
  message: HTMLTextAreaElement;
  openWorkspace(): boolean;
  closeSelection(target: SessionTarget): void;
  refresh(): void;
  send(target: SessionTarget): Promise<void>;
}

const [drafts, setDrafts] = createStore<Record<string, ConversationDraft>>({});
export const activeDraft = (): ConversationDraft | undefined => drafts[view.activeCreation];
export function draftMetadata(draft: ConversationDraft, writing: boolean) {
  const model = draft.selection;
  return {
    agentMode: draft.agentMode ?? "interactive" as const, model: model?.option.name ?? "auto", modelId: model?.option.id ?? "auto",
    reasoningEffort: model?.reasoningEffort, contextTier: model?.contextTier,
    canChangeMode: true, canChangeModel: true, modelEnabled: writing,
  };
}
export function setDraftSettings(settings: Pick<ConversationDraft, "selection" | "agentMode">) {
  const draft = activeDraft();
  if (draft && !draft.busy) setDrafts(draft.id, settings);
}
function revealDraft(draft: ConversationDraft) {
  if (!draft.cwd || !draft.text) return;
  const key = projectKey(draft.machineId, draft.cwd);
  if (!view.expandedProjects.includes(key)) setView("expandedProjects", keys => [...keys, key].slice(-1000));
}
// Sidebar membership changes only when text crosses the empty boundary or a launch starts/stops.
export const savedDrafts = () => Object.values(drafts).filter(draft => draft.hasText && !draft.busy);
const discard = (id: string) => setDrafts(produce(items => { delete items[id]; }));

export class ConversationDrafts {
  private sequence = 0;
  private waiting = new Map<string, { sessionId: string; cwd: string; revision: number; timer: number }>();

  constructor(private context: Context) {
    const clear = () => {
      for (const item of this.waiting.values()) clearTimeout(item.timer);
      this.waiting.clear();
      setDrafts(reconcile({}));
    };
    createEffect(on(() => view.signedIn, signedIn => { if (!signedIn) clear(); }));
    createEffect(on([() => view.inventoryRevision, () => view.auth.signingOut], () => {
      if (this.waiting.size) queueMicrotask(() => this.register());
    }));
    onCleanup(clear);
  }

  open(project?: Destination) {
    const selected = project ?? (view.page === "project" ? view.projectSessions[0] : view.page === "machines" ? undefined :
      view.inventorySessions.find(row => row.id === view.selectedId));
    const machineId = selected?.machineId ?? (view.page === "machines" && view.selectedMachine || view.machine.all.find(m => m.connected)?.id || "");
    const cwd = selected?.cwd ?? "";
    const existing = activeDraft() ?? Object.values(drafts).find(d => d.machineId === machineId && d.cwd === cwd);
    if (existing) return this.select(existing.id);
    for (const draft of Object.values(drafts)) {
      if (!draft.busy && !draft.text && !this.context.images.has(draft)) discard(draft.id);
    }
    if (Object.keys(drafts).length >= MAX_PENDING_COMMANDS) return this.context.notify("Finish an existing draft first.");
    const id = `draft:${++this.sequence}`;
    setDrafts(id, { id, generation: "local", machineId, cwd, text: "", hasText: false, busy: false, error: "", uncertain: false });
    this.select(id);
  }

  select(id: string) {
    const draft = drafts[id];
    const { state, input, message } = this.context;
    if (!draft || !this.context.openWorkspace()) return;
    batch(() => {
      if (state.selection) this.context.closeSelection(state.selection);
      if (id !== view.activeCreation) state.revision++;
      setView({ activeCreation: id, sessionPanel: "", composerPanel: "", sidebarPreview: false });
      message.value = draft.busy ? "" : draft.text;
      input.configure(draftKey(draft), { modes: [inputModes.immediate, inputModes.enqueue], defaultMode: "immediate", commands: [] },
        draft.queued ? "enqueue" : "immediate");
      revealDraft(draft);
      input.update();
      notice("draft-notice"); notice("command-feedback"); notice("action-error");
      this.context.refresh();
    });
    queueMicrotask(() => { if (activeDraft() === draft) message.focus({ preventScroll: true }); });
  }

  change(patch: Partial<Pick<ConversationDraft, "machineId" | "cwd" | "launcher">>) {
    const draft = activeDraft();
    if (!draft || draft.busy) return;
    if (patch.machineId && patch.machineId !== draft.machineId) setDrafts(draft.id, "selection", undefined);
    setView("composerPanel", "");
    setDrafts(draft.id, { ...patch, error: "", uncertain: false });
    revealDraft(draft);
    this.context.refresh();
  }

  store(draft: ConversationDraft, text: string) {
    if (draft.busy) return;
    const first = !draft.hasText;
    setDrafts(draft.id, { text, hasText: Boolean(text), queued: this.context.input.mode === "enqueue" });
    if (first) revealDraft(draft);
  }

  async submit() {
    const draft = activeDraft();
    const { state, machineRequest, aliases } = this.context;
    if (!draft || !state.canSend || draft.busy || draft.uncertain) return;
    const { id, machineId } = draft, revision = state.revision;
    const current = () => drafts[id] === draft && state.authenticated;
    let requested = false;
    setView("composerPanel", "");
    setDrafts(id, { busy: true, error: "" });
    this.context.message.value = "";
    this.context.input.update();
    this.context.refresh();
    try {
      const caps = await machineRequest(machineId, { operation: "session-capabilities" });
      if (caps.operation !== "session-capabilities") throw new RequestFailure("protocol");
      const preferred = draft.launcher ?? caps.settings?.defaultLauncher ?? "tmux";
      const option = caps.launchers?.find(item => item.id === preferred);
      const available = (draft.launcher || option?.available) ? option : caps.launchers?.find(item => item.available);
      if (!caps.background || !caps.available || !available?.available)
        throw new Error(caps.reason || option?.reason || "No background launcher is available on this machine.");
      const launcher = available.id, nativeId = commandId();
      const path = draft.cwd.trim() || caps.root || "";
      const cwd = normalizeAbsolutePath(path) ?? (caps.root && normalizeAbsolutePath(`${caps.root}/${path}`));
      if (!cwd) throw new Error("Choose a project or enter an absolute working directory.");
      const projectAlias = aliases.name({ kind: "project", machineId, cwd });
      const project = launchProject(cwd, projectAlias);
      let herdr: HerdrTarget | undefined;
      if (launcher === "herdr") {
        if (!caps.herdrSessionSelection) throw new Error("Update the daemon to launch in Herdr.");
        const spaces = await machineRequest(machineId, { operation: "herdr-workspaces", session: "" });
        if (spaces.operation !== "herdr-workspaces" || spaces.session !== "") throw new RequestFailure("protocol");
        const matches = spaces.running ? spaces.spaces.filter(space => space.name === project) : [];
        herdr = { session: "", tab: pendingSessionTitle(nativeId), space: matches.length === 1
          ? { mode: "existing", id: matches[0]!.id } : { mode: "new", name: project } };
      }
      if (!current() || state.signingOut || state.page !== "sessions" || activeDraft() !== draft || state.revision !== revision || !state.viewVisible ||
          !state.online || !state.inventory.machineById.get(machineId)?.connected) throw new Error("Target changed. Nothing was started.");
      const sessionId = sessionKey(machineId, "extension", nativeId);
      setView("sidebarGroups", "sessions", true);
      setView("creations", rows => [{ id: sessionId, machineId, cwd, projectAlias, draftId: id }, ...rows]);
      const key = projectKey(machineId, cwd);
      if (!view.expandedProjects.includes(key)) setView("expandedProjects", keys => [...keys, key].slice(-1000));
      requested = true;
      const reply = await machineRequest(machineId, { operation: "session-open", id: nativeId, cwd, launcher,
        ...(caps.launchNames ? { names: { project } } : {}),
        ...(herdr ? { herdr } : { tmux: caps.settings?.tmux ?? { mode: "isolated" } }) });
      if (!current()) return;
      if (reply.operation !== "session-open" || reply.nativeSessionId !== nativeId || reply.launcher !== launcher ||
          projectKey(machineId, reply.cwd) !== key) throw new RequestFailure("protocol");
      const timer = window.setTimeout(() => this.fail(draft, "Session registration timed out.", true), 60000);
      this.waiting.set(id, { sessionId, cwd, revision, timer });
      this.register();
    } catch (error) {
      if (!current()) return;
      const rejected = error instanceof RequestFailure && error.kind === "http" && [400, 403, 404, 413, 429].includes(error.status);
      this.fail(draft, error instanceof Error && !(error instanceof RequestFailure) ? error.message : machineError(error), requested && !rejected);
    }
  }

  private fail(draft: ConversationDraft, message: string, uncertain: boolean) {
    this.waiting.delete(draft.id);
    const error = uncertain ? `${message} Check the session list before starting another. Nothing was sent.` : message;
    setDrafts(draft.id, { busy: false, error, uncertain });
    setView("creations", rows => rows.filter(row => row.draftId !== draft.id));
    if (activeDraft() === draft) {
      this.context.message.value = draft.text;
      this.context.input.update();
      this.context.refresh();
    }
    else this.context.notify(error);
  }

  private register() {
    const { state, images } = this.context;
    if (!state.authenticated || state.signingOut) return;
    for (const [id, launch] of this.waiting) {
      const session = state.sessions.find(s => s.connected && s.id === launch.sessionId);
      if (!session) continue;
      clearTimeout(launch.timer);
      const draft = drafts[id]!;
      if (session.adapter !== "extension" || sessionKey(session.machineId, "extension", session.nativeSessionId) !== launch.sessionId ||
          projectKey(session.machineId, session.cwd) !== projectKey(draft.machineId, launch.cwd) ||
          state.selection?.id === session.id || state.drafts.has(draftKey(session)) || images.has(session)) {
        this.fail(draft, "The registered session or draft changed.", true);
        continue;
      }
      this.waiting.delete(id);
      void this.finish(draft, session, launch.revision);
    }
  }

  private async finish(draft: ConversationDraft, session: RuntimeState["sessions"][number], revision: number) {
    const { state, images, selectSession, send, notify, request } = this.context;
    const { id } = draft;
    const active = () => activeDraft() === draft && !state.selection && view.page === "sessions";
    const registered = () => state.sessions.find(s => s.id === session.id && s.generation === session.generation &&
      s.machineId === session.machineId && s.cwd === session.cwd);
    const current = () => {
      const target = registered();
      return active() && state.revision === revision && state.viewVisible && state.authenticated && !state.signingOut &&
        !state.authBusy && state.online && state.socketStatus.state === "connected" && !state.sending &&
        state.pendingCommands.size < MAX_PENDING_COMMANDS && state.inventory.machineById.get(session.machineId)?.connected &&
        target?.connected && !target.restarting && target.capabilities.prompt ? target : undefined;
    };
    let failure = "";
    try {
      for (const text of [draft.selection?.command, draft.agentMode && `/mode ${draft.agentMode}`]) {
        if (!text) continue;
        const target = current();
        if (!target?.capabilities.input?.slashCommands.some(item => text.startsWith(`/${item.name} `)))
          throw new Error("The new session cannot apply the selected settings.");
        const command = { id: commandId(), sessionId: session.id, generation: session.generation, kind: "slash" as const, text };
        let result = await postCommand(request, command);
        // An accepted model change can still be deferred by Copilot.
        for (let attempt = 0; result.status === "queued" && attempt < 20 && current(); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 300));
          if (!current()) break;
          result = await readCommandReceipt(request, command) ?? result;
        }
        if (result.status !== "completed") throw new Error(result.error || "The selected settings were not confirmed.");
      }
    } catch (error) {
      failure = error instanceof Error && !(error instanceof RequestFailure) ? error.message : "Could not confirm session settings.";
    }
    if (drafts[id] !== draft || !state.authenticated) return;
    if (state.selection?.id === session.id || state.drafts.has(draftKey(session)) || images.has(session) || !registered()) {
      this.fail(draft, "The registered session or draft changed.", true);
      return;
    }
    const target = current();
    if (draft.queued && target && !target.capabilities.input?.modes.includes("enqueue")) failure = "Queue is unavailable.";
    state.drafts.set(draftKey(session), { text: draft.text, mode: draft.queued ? "enqueue" : undefined });
    images.move(draft, session);
    batch(() => {
      const selected = active() && !state.signingOut;
      setView("creations", rows => rows.filter(row => row.draftId !== id));
      if (view.activeCreation === id && !selected) setView("activeCreation", "");
      discard(id);
      if (selected) {
        setView("activeCreation", session.id);
        selectSession(session.id);
      } else this.context.refresh();
    });
    if (target && !failure) void send(session);
    else notify(`${failure || "Session started."} Review the draft in the new session before sending.`);
  }
}
