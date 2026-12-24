import { batch, createEffect, createMemo, on, onCleanup } from "solid-js";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import { promptSyntaxError } from "../../../../extensions/copilot/input.mjs";
import { imageInputError, MAX_IMAGES } from "../../../../extensions/copilot/image-input.mjs";
import { sessionKey, type AgentMode } from "../../../../src/protocol.ts";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { launchLabel, launchProject, pendingSessionTitle } from "../../../../src/protocol/session-names.ts";
import type { HerdrTarget, SessionLauncherKind, SessionLaunchSettings } from "../../../../src/protocol/machine-workspace-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { draftKey, MAX_PENDING_COMMANDS, type NamedSession, type PendingCommand, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import { issueAgentOpen, notice, setView, view, type ModelOption } from "../../app/state.ts";
import { postCommand, readCommandReceipt } from "../../app/command-response.ts";
import { normalizeAbsolutePath } from "../../shared/absolute-path.ts";
import { commandId, supportsSecureIds } from "../../shared/command-id.ts";
import { RequestFailure, type Request } from "../../shared/request.ts";
import { inputModes, type InputComposer } from "../composer/controller.ts";
import { machineError } from "../machines/types.ts";
import type { IssueLaunch } from "../projects/issue-launch.ts";
import type { TimelineController } from "../timeline/controller.ts";
import { BoundedCache, estimatedBytes } from "../timeline/state.ts";
import type { AgentChoice } from "./agent-choice.tsx";

interface Destination { machineId: string; cwd: string }
interface DraftModel { option: ModelOption; reasoningEffort?: string; contextTier?: "default" | "long_context" }
interface ConversationDraft extends Destination, SessionTarget {
  native?: AgentChoice;
  issue?: Pick<IssueLaunch, "issueId" | "title"> & { direct: boolean };
  queued?: boolean;
  agentMode?: AgentMode;
  selection?: DraftModel & { command: string };
  inherited?: DraftModel;
  launcher?: SessionLauncherKind;
  text: string;
  hasText: boolean;
  busy: boolean;
  launchSessionId?: string;
  error: string;
  uncertain: boolean;
}
interface Context extends Pick<ApplicationActions, "images" | "aliases" | "machineRequest" | "notify" | "selectSession" | "projectRequest" | "issueAgent"> {
  state: RuntimeState;
  request: Request;
  input: InputComposer;
  message: HTMLTextAreaElement;
  timeline: TimelineController;
  updateReaders(): void;
  syncSessions(): void;
  openWorkspace(): boolean;
  closeSelection(target: SessionTarget): void;
  refresh(transferredId?: string): void;
  sendFirst(session: NamedSession, draft: ConversationDraft): PendingCommand | undefined;
}

const [drafts, setDrafts] = createStore<Record<string, ConversationDraft>>({});
export const activeDraft = (): ConversationDraft | undefined => drafts[view.activeCreation];
export function issueLaunchDraft({ machineId, cwd }: Destination, issueId: number, includeEdits = false) {
  const matches = Object.values(drafts).filter(d => d.issue?.issueId === issueId && d.machineId === machineId && d.cwd === cwd);
  return matches.find(d => d.busy || d.uncertain || d.error || d.issue?.direct) ?? (includeEdits ? matches[0] : undefined);
}
export function pendingIssueSessions() {
  const pending = new Map<string, string>();
  for (const draft of Object.values(drafts)) {
    if (draft.issue && draft.busy && draft.launchSessionId)
      pending.set(`${projectKey(draft.machineId, draft.cwd)}:${draft.issue.issueId}`, draft.launchSessionId);
  }
  return pending;
}
const defaults = new BoundedCache<string, DraftModel>(24, { maxWeight: 64 * 1024, weigh: estimatedBytes });
export function rememberLaunchModel(machineId: string, settings?: SessionLaunchSettings, models?: ModelOption[]) {
  const id = settings?.defaultModel;
  if (!id || id === "auto") { defaults.delete(machineId); return; }
  const cached = defaults.get(machineId)?.option;
  const option = models?.find(row => row.id === id) ?? (cached?.id === id ? cached : { id, name: id });
  defaults.set(machineId, { option, reasoningEffort: settings.defaultReasoningEffort ?? undefined,
    contextTier: settings.defaultContextTier ?? undefined });
}
export function modelCommand(id: string, effort?: string | null, tier?: DraftModel["contextTier"]) {
  const reasoning = effort === null ? " --reasoning-default" : effort ? ` --reasoning ${effort}` : "";
  return `/model ${id}${reasoning}${tier ? ` --context ${tier}` : ""}`;
}
export function updateDraftControls(state: RuntimeState, input: InputComposer, images: Context["images"], text: string, valid?: boolean) {
  const draft = activeDraft(), target = state.selection ?? draft;
  const hasDraft = !draft?.busy && (/\S/.test(text) || Boolean(target && images.has(target)));
  const available = !draft || !draft.uncertain && state.online && state.socketStatus.state === "connected" && state.inventory.machineById.get(draft.machineId)?.connected;
  state.canSend = Boolean(available && input.enabled && hasDraft && text.length <= 65536 && state.pendingCommands.size < MAX_PENDING_COMMANDS &&
    images.canSend && (valid ?? input.valid));
  const previous = unwrap(view).controls, showCharacters = text.length >= 60000 && text.length <= 65536;
  const charactersLeft = showCharacters ? (65536 - text.length).toLocaleString() : "";
  if (previous.hasDraft !== hasDraft || previous.canSend !== state.canSend || previous.showCharacters !== showCharacters || previous.charactersLeft !== charactersLeft)
    setView("controls", { hasDraft, canSend: state.canSend, showCharacters, charactersLeft });
}
export function draftMetadata(draft: ConversationDraft, writing: boolean) {
  if (draft.native) return {
    agentMode: undefined, model: draft.native.model || "CLI default", modelId: draft.native.model,
    reasoningEffort: undefined, contextTier: undefined, canChangeMode: false, canChangeModel: false, modelEnabled: false,
  };
  const model = draft.selection ?? draft.inherited;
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
  if (draft.issue || !draft.cwd || !draft.text) return;
  const key = projectKey(draft.machineId, draft.cwd);
  if (!view.expandedProjects.includes(key)) setView("expandedProjects", keys => [...keys, key].slice(-1000));
}
// Sidebar membership changes only when text crosses the empty boundary or a launch starts/stops.
export const savedDrafts = () => Object.values(drafts).filter(draft => !draft.issue && draft.hasText && !draft.busy);
const discard = (id: string) => setDrafts(produce(items => { delete items[id]; }));
function inWorkspace(draft: ConversationDraft) {
  return draft.issue ? issueAgentOpen() && view.issueAgent?.id === draft.id : view.page === "sessions";
}

export class ConversationDrafts {
  private sequence = 0;
  private prepared?: { draft: ConversationDraft; machineId: string; expires: number; result: ReturnType<Context["machineRequest"]> };
  private waiting = new Map<string, { sessionId: string; cwd: string; timer: number }>();

  constructor(private context: Context) {
    const clear = () => {
      for (const item of this.waiting.values()) clearTimeout(item.timer);
      this.waiting.clear();
      defaults.clear();
      setDrafts(reconcile({}));
    };
    const defaultTarget = createMemo(() => {
      const draft = activeDraft();
      return draft && view.signedIn && !view.auth.signingOut && !view.connection.reconnecting && inWorkspace(draft) && !draft.busy &&
        view.machine.all.some(machine => machine.id === draft.machineId && machine.connected) ? `${draft.id}\0${draft.machineId}` : "";
    });
    createEffect(on(defaultTarget, target => {
      const draft = activeDraft();
      if (!target || !draft) return;
      const { machineId } = draft;
      const controller = new AbortController();
      const prepared = this.prepared = { draft, machineId, expires: performance.now() + 10000,
        result: context.machineRequest(machineId, { operation: "session-capabilities" }, controller.signal) };
      onCleanup(() => {
        // Submit takes ownership before busy tears down this effect.
        if (this.prepared !== prepared) return;
        this.prepared = undefined;
        controller.abort();
      });
      const update = () => {
        const model = defaults.get(machineId);
        if (unwrap(draft).inherited === model) return;
        setDrafts(draft.id, { inherited: model });
        if (!draft.selection) context.refresh();
      };
      update();
      void prepared.result.then(reply => {
        if (this.prepared !== prepared || reply.operation !== "session-capabilities") return;
        if (!reply.available) this.prepared = undefined;
        const catalog = context.state.sessions.find(session => session.machineId === machineId &&
          session.models?.some(model => model.id === reply.settings?.defaultModel))?.models;
        rememberLaunchModel(machineId, reply.settings, catalog);
        update();
      }).catch(() => { if (this.prepared === prepared) this.prepared = undefined; });
    }));
    createEffect(on(() => view.signedIn, signedIn => { if (!signedIn) clear(); }));
    const starting = createMemo(() => {
      const draft = activeDraft();
      return draft?.busy && draft.launchSessionId ? draft : undefined;
    });
    createEffect(on(starting, draft => {
      const { timeline, images } = context;
      context.updateReaders();
      if (!draft) {
        timeline.outbox.setDraftPreview();
        if (!timeline.session) timeline.clear(true);
        return;
      }
      timeline.outbox.setDraftPreview({ id: commandId(), sessionId: draft.id, generation: draft.generation,
        text: draft.text, attachments: images.attachments(draft, draft.text) });
      timeline.showOutgoing();
      timeline.stateChanged();
    }, { defer: true }));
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
    const active = activeDraft();
    const existing = active && !active.issue ? active :
      Object.values(drafts).find(d => !d.issue && d.machineId === machineId && d.cwd === cwd);
    if (existing) return this.select(existing.id);
    for (const draft of Object.values(drafts)) {
      if (!draft.issue && !draft.busy && !draft.text && !this.context.images.has(draft)) discard(draft.id);
    }
    if (Object.keys(drafts).length >= MAX_PENDING_COMMANDS) return this.context.notify("Finish an existing draft first.");
    const id = `draft:${++this.sequence}`;
    setDrafts(id, { id, generation: "local", machineId, cwd, text: "", hasText: false, busy: false, error: "", uncertain: false });
    this.select(id);
  }

  openIssue(target: IssueLaunch, action: "send" | "edit") {
    const { state, images, issueAgent } = this.context;
    const { machineId, cwd, issueId, title } = target;
    if (!state.authenticated || state.signingOut || view.page !== "project" ||
        projectKey(machineId, cwd) !== view.projectId || view.projectRoute !== `/i/${issueId}`) return;
    // New sends the saved issue, never private edits left in a closed composer.
    const imageError = target.images && target.images.length > MAX_IMAGES && imageInputError(target.images);
    if (imageError) action = "edit";
    const existing = issueLaunchDraft(target, issueId, action === "edit");
    if (!existing && Object.keys(drafts).length >= MAX_PENDING_COMMANDS) return this.context.notify("Finish an existing draft first.");
    const id = existing?.id ?? `draft:${++this.sequence}`;
    if (!existing) {
      setDrafts(id, { id, generation: "local", machineId, cwd, issue: { issueId, title, direct: action === "send" },
        text: target.draft, hasText: Boolean(target.draft), busy: false, error: "", uncertain: false });
      images.restore(drafts[id]!, target.images);
      if (action === "send") {
        const draft = drafts[id]!;
        const error = promptSyntaxError(draft.text) || (draft.text.length > 65536 && "The first message exceeds 65,536 characters.");
        if (error) return this.fail(draft, error, false);
        if (!state.online || state.socketStatus.state !== "connected" || !state.inventory.machineById.get(machineId)?.connected ||
            state.authBusy || !supportsSecureIds() || state.pendingCommands.size >= MAX_PENDING_COMMANDS)
          return this.fail(draft, "Unable to start the session. Check the connection and pending requests.", false);
        void this.launch(draft);
        return;
      }
    }
    batch(() => {
      issueAgent.open(issueId, id, "");
      if (existing?.busy) setView("issueAgent", "status", "starting");
      this.select(id);
      if (imageError && !existing) notice("action-error", `${imageError} Remove extra images in this draft. Issue originals are unchanged.`);
    });
  }

  select(id: string) {
    const draft = drafts[id];
    const { state, input, message } = this.context;
    if (!draft || !(draft.issue ? inWorkspace(draft) : this.context.openWorkspace())) return;
    batch(() => {
      if (state.selection) this.context.closeSelection(state.selection);
      if (id !== view.activeCreation) state.revision++;
      setView({ activeCreation: id, sessionPanel: "", composerPanel: "", sidebarPreview: false });
      message.value = draft.busy ? "" : draft.text;
      input.configure(draftKey(draft), { adapter: draft.native?.agent ?? "extension",
        modes: [inputModes.immediate, inputModes.enqueue], defaultMode: "immediate", commands: [] },
        draft.queued ? "enqueue" : "immediate");
      revealDraft(draft);
      input.update();
      notice("draft-notice"); notice("command-feedback"); notice("action-error");
      this.context.refresh();
    });
    queueMicrotask(() => {
      if (activeDraft() !== draft || draft.busy || draft.issue && view.compact) return;
      (message.hidden ? document.getElementById("message-rich") : message)?.focus({ preventScroll: true });
    });
  }

  change(patch: Partial<Pick<ConversationDraft, "machineId" | "cwd" | "launcher" | "native">>) {
    const draft = activeDraft();
    if (!draft || draft.busy || draft.issue && Object.keys(patch).length) return;
    setView("composerPanel", "");
    const changedMachine = patch.machineId && patch.machineId !== draft.machineId;
    setDrafts(draft.id, { ...patch, ...(changedMachine && { selection: undefined, inherited: undefined, native: undefined }),
      error: "", uncertain: false });
    if (changedMachine || "native" in patch) {
      this.context.input.configure(draftKey(draft), { adapter: draft.native?.agent ?? "extension",
        modes: [inputModes.immediate, inputModes.enqueue], defaultMode: "immediate", commands: [] });
      this.context.input.update();
    }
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
    if (!draft || !inWorkspace(draft) || !this.context.state.canSend || draft.busy || draft.uncertain) return;
    return this.launch(draft);
  }

  private async launch(draft: ConversationDraft) {
    const { state, machineRequest, aliases, images } = this.context;
    const { id, machineId } = draft;
    const native = draft.native && { agent: draft.native.agent, revision: draft.native.revision };
    const codex = native?.agent === "codex";
    const attachments = images.attachments(draft);
    if (attachments?.length && native?.agent === "claude")
      return notice("action-error", "Claude Code does not accept image attachments through erga.");
    const imageError = attachments?.length && imageInputError(attachments, codex ? "codex" : undefined);
    if (imageError && !draft.issue) return notice("action-error", `${imageError} Remove or resize images before sending.`);
    if (imageError && attachments.length > MAX_IMAGES)
      return notice("action-error", `${imageError} Remove extra images before sending.`);
    const nativeId = commandId();
    let sessionId = sessionKey(machineId, native?.agent ?? "extension", nativeId);
    const issueId = draft.issue?.issueId;
    const current = () => drafts[id] === draft && state.authenticated;
    const prepared = this.prepared;
    const capabilities = prepared?.draft === draft && prepared.machineId === machineId && prepared.expires > performance.now()
      ? prepared.result : undefined;
    if (capabilities) this.prepared = undefined;
    const preflight = async (query: { operation: "session-capabilities" } | { operation: "herdr-workspaces"; session: "" }) => {
      try {
        const cached = query.operation === "session-capabilities" ? capabilities : undefined;
        return await (cached ?? machineRequest(machineId, query));
      } catch (error) {
        if (!draft.issue || !current() || state.signingOut || !(error instanceof RequestFailure) || error.kind !== "network") throw error;
        return machineRequest(machineId, query);
      }
    };
    let requested = false;
    batch(() => {
      setDrafts(id, { busy: true, launchSessionId: imageError ? undefined : sessionId, error: "" });
      if (activeDraft() !== draft) return;
      setView("composerPanel", "");
      if (draft.issue) setView("issueAgent", "status", "starting");
      this.context.message.value = "";
      this.context.input.update();
      this.context.refresh();
    });
    try {
      const [caps, copies] = await Promise.all([
        preflight({ operation: "session-capabilities" }),
        imageError ? images.prepareIssueCopies(draft) : undefined,
      ]);
      if (caps.operation !== "session-capabilities") throw new RequestFailure("protocol");
      if (!current()) return;
      // The outgoing preview uses the same attachment limits as the first command.
      if (copies) batch(() => {
        images.take(draft);
        images.restore(draft, copies);
        setDrafts(id, "launchSessionId", sessionId);
      });
      rememberLaunchModel(machineId, caps.settings);
      setDrafts(id, { inherited: defaults.get(machineId) });
      const preferred = draft.launcher ?? caps.settings?.defaultLauncher ?? "tmux";
      const option = caps.launchers?.find(item => item.id === preferred);
      const available = (draft.issue || draft.launcher || option?.available) ? option : caps.launchers?.find(item => item.available);
      if (!caps.background || !native && !caps.available || !codex && !available?.available)
        throw new Error(caps.reason || option?.reason || "No background launcher is available on this machine.");
      const launcher = codex ? "tmux" : available!.id;
      const path = draft.cwd.trim() || caps.root || "";
      const cwd = draft.issue ? draft.cwd : normalizeAbsolutePath(path) ?? (caps.root && normalizeAbsolutePath(`${caps.root}/${path}`));
      if (!cwd) throw new Error("Choose a project or enter an absolute working directory.");
      const projectAlias = aliases.name({ kind: "project", machineId, cwd });
      const project = launchProject(cwd, projectAlias);
      const title = draft.issue ? launchLabel(draft.issue.title) : undefined;
      let herdr: HerdrTarget | undefined;
      if (launcher === "herdr") {
        if (!caps.herdrSessionSelection) throw new Error("Update the daemon to launch in Herdr.");
        const spaces = await preflight({ operation: "herdr-workspaces", session: "" });
        if (spaces.operation !== "herdr-workspaces" || spaces.session !== "") throw new RequestFailure("protocol");
        const matches = spaces.running ? spaces.spaces.filter(space => space.name === project) : [];
        herdr = { session: "", tab: title ?? pendingSessionTitle(nativeId), space: matches.length === 1
          ? { mode: "existing", id: matches[0]!.id } : { mode: "new", name: project } };
      }
      if (!current() || state.signingOut || !state.online || !state.inventory.machineById.get(machineId)?.connected)
        throw new Error("Target changed. Nothing was started.");
      const key = projectKey(machineId, cwd);
      if (!draft.issue) {
        setView("creations", rows => [{ id: sessionId, machineId, cwd, projectAlias, draftId: id }, ...rows]);
        if (activeDraft() === draft) {
          setView("sidebarGroups", "sessions", true);
          if (!view.expandedProjects.includes(key)) setView("expandedProjects", keys => [...keys, key].slice(-1000));
        }
      }
      requested = true;
      try {
        const reply = await machineRequest(machineId, { operation: "session-open", id: nativeId, cwd, launcher, issueId, native,
          ...(caps.launchNames ? { names: { project, title } } : {}),
          ...(!codex && (herdr ? { herdr } : { tmux: caps.settings?.tmux ?? { mode: "isolated" } })) });
        if (reply.operation !== "session-open" || reply.id !== nativeId || reply.agent !== native?.agent ||
            !codex && reply.nativeSessionId !== nativeId || reply.launcher !== (codex ? "app-server" : launcher) ||
            projectKey(machineId, reply.cwd) !== key) throw new RequestFailure("protocol");
        if (codex && current()) {
          sessionId = sessionKey(machineId, "codex", reply.nativeSessionId);
          setDrafts(id, "launchSessionId", sessionId);
          setView("creations", row => row.draftId === id, "id", sessionId);
        }
      } catch (error) {
        if (!draft.issue || !current() || state.signingOut || !(error instanceof RequestFailure) ||
            !(error.kind === "network" || error.status >= 500)) throw error;
        // Look up the daemon's committed receipt. Never repeat session-open.
        const info = await machineRequest(machineId, { operation: "session-launch-info", nativeSessionId: nativeId }).catch(() => null);
        if (info?.operation !== "session-launch-info" || info.nativeSessionId !== nativeId || info.launch?.launcher !== launcher) throw error;
      }
      if (!current()) return;
      this.waitForRegistration(draft, sessionId, cwd);
    } catch (error) {
      if (!current()) return;
      const rejected = error instanceof RequestFailure && error.kind === "http" && [400, 403, 404, 413, 429].includes(error.status);
      this.fail(draft, error instanceof Error && !(error instanceof RequestFailure) ? error.message : machineError(error), requested && !rejected);
    }
  }

  private waitForRegistration(draft: ConversationDraft, sessionId: string, cwd: string) {
    const launch = { sessionId, cwd, timer: 0 };
    this.waiting.set(draft.id, launch);
    // Socket notifications normally win. Bound the catch-up reads if a registration change was missed.
    const deadline = performance.now() + 60000;
    let delay = draft.issue ? 2000 : 60000;
    const check = () => {
      if (this.waiting.get(draft.id) !== launch) return;
      this.register();
      if (!this.waiting.has(draft.id)) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return this.fail(draft, "Session registration timed out.", true);
      if (draft.issue && !this.context.state.signingOut) this.context.syncSessions();
      delay = Math.min(delay * 2, 15000);
      launch.timer = window.setTimeout(check, Math.min(remaining, delay));
    };
    launch.timer = window.setTimeout(check, delay);
    this.register();
  }

  private fail(draft: ConversationDraft, message: string, uncertain: boolean) {
    this.waiting.delete(draft.id);
    const error = uncertain ? `${message} Check the session list before starting another. Nothing was sent.` : message;
    setDrafts(draft.id, { busy: false, error, uncertain });
    setView("creations", rows => rows.filter(row => row.draftId !== draft.id));
    if (activeDraft() === draft) {
      if (draft.issue && inWorkspace(draft)) setView("issueAgent", "status", "draft");
      this.context.message.value = draft.text;
      this.context.input.update();
      this.context.refresh();
    }
    else this.context.notify(error);
  }

  private register() {
    const { state } = this.context;
    if (!state.authenticated || state.signingOut) return;
    for (const [id, launch] of this.waiting) {
      const session = state.sessions.find(s => s.connected && s.id === launch.sessionId);
      if (!session) continue;
      clearTimeout(launch.timer);
      const draft = drafts[id]!;
      const sameProject = projectKey(session.machineId, session.cwd) === projectKey(draft.machineId, launch.cwd);
      if (draft.issue && !sameProject) {
        if (inWorkspace(draft)) this.context.issueAgent.close();
        this.fail(draft, "The session registered outside this project. No issue draft or link was added.", true);
        continue;
      }
      if (session.adapter !== (draft.native?.agent ?? "extension") || sessionKey(session.machineId, session.adapter, session.nativeSessionId) !== launch.sessionId ||
          !sameProject) {
        this.fail(draft, "The registered session or draft changed.", true);
        continue;
      }
      this.waiting.delete(id);
      void this.finish(draft, session);
    }
  }

  private async finish(draft: ConversationDraft, session: NamedSession) {
    const { state, images, selectSession, sendFirst, notify, request } = this.context;
    const { id } = draft;
    const active = () => activeDraft() === draft && !state.selection && inWorkspace(draft);
    const registered = () => state.sessions.find(s => s.id === session.id && s.generation === session.generation &&
      s.machineId === session.machineId && s.cwd === session.cwd);
    const current = () => {
      const target = registered();
      return drafts[id] === draft && state.authenticated && !state.signingOut &&
        !state.authBusy && state.online && state.socketStatus.state === "connected" &&
        state.pendingCommands.size < MAX_PENDING_COMMANDS && state.inventory.machineById.get(session.machineId)?.connected &&
        target?.connected && !target.restarting && target.capabilities.prompt ? target : undefined;
    };
    let failure = "";
    if (draft.issue) {
      if (active()) setView("issueAgent", "status", "linking");
      const canLink = () => drafts[id] === draft && state.authenticated && !state.signingOut && !!registered()?.connected;
      try {
        if (!canLink()) throw new RequestFailure("cancelled");
        const refresh = view.projectRefresh;
        await this.context.projectRequest.linkIssueSession({ machineId: draft.machineId, cwd: draft.cwd,
          issueId: draft.issue.issueId, sessionId: session.id, generation: session.generation });
        if (!canLink()) throw new RequestFailure("cancelled");
        if (refresh === view.projectRefresh && view.projectId === projectKey(draft.machineId, draft.cwd))
          setView("projectRefresh", n => n + 1);
      } catch {
        if (drafts[id] === draft && state.authenticated)
          this.fail(draft, "Session started, but the issue link could not be confirmed.", true);
        return;
      }
    }
    try {
      const inherited = draft.inherited;
      const mismatch = inherited && (session.model && session.model !== inherited.option.id ||
        inherited.reasoningEffort && session.reasoningEffort && session.reasoningEffort !== inherited.reasoningEffort ||
        inherited.contextTier && session.contextTier && session.contextTier !== inherited.contextTier);
      const model = draft.selection?.option.id === "auto" && !inherited ? undefined :
        draft.selection?.command ?? (mismatch && modelCommand(inherited.option.id, inherited.reasoningEffort, inherited.contextTier));
      for (const text of draft.native ? [] : [model, draft.agentMode && `/mode ${draft.agentMode}`]) {
        if (!text) continue;
        const target = current();
        if (!target?.capabilities.input?.slashCommands.some(item => text.startsWith(`/${item.name} `)))
          throw new Error("The new session cannot apply the selected settings.");
        const command = { id: commandId(), sessionId: session.id, generation: session.generation, kind: "slash" as const, text };
        const sent = performance.now();
        let result = await postCommand(request, command, { waitForReceipt: true });
        // An accepted model change can still be deferred by Copilot.
        for (let attempt = 0; result.status === "queued" && attempt < 20 && current(); attempt++) {
          const delay = attempt ? 300 : 300 - (performance.now() - sent);
          if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
          if (!current()) break;
          result = await readCommandReceipt(request, command) ?? result;
        }
        if (result.status !== "completed") throw new Error(result.error || "The selected settings were not confirmed.");
      }
    } catch (error) {
      failure = error instanceof Error && !(error instanceof RequestFailure) ? error.message : "Could not confirm session settings.";
    }
    if (drafts[id] !== draft || !state.authenticated) return;
    const target = current();
    if (draft.queued && target && !target.capabilities.input?.modes.includes("enqueue")) failure = "Queue is unavailable.";
    // Submission belongs to the launch. Only the UI handoff depends on selection.
    const sent = target && !failure ? sendFirst(target, draft) : undefined;
    if (!sent) {
      if (state.selection?.id === session.id || state.drafts.has(draftKey(session)) || images.has(session) || !registered()) {
        this.fail(draft, "The registered session or draft changed.", true);
        return;
      }
      state.drafts.set(draftKey(session), { text: draft.text, mode: draft.queued ? "enqueue" : undefined });
      images.move(draft, session);
    }
    batch(() => {
      const selected = active() && !state.signingOut;
      setView("creations", rows => rows.filter(row => row.draftId !== id));
      if (view.activeCreation === id && !selected) setView("activeCreation", "");
      discard(id);
      if (selected) {
        setView("activeCreation", session.id);
        if (draft.issue) this.context.issueAgent.registered(id, session);
        else selectSession(session.id);
        if (sent && state.selection?.id === session.id && state.selection.generation === session.generation) {
          sent.clearedVersion = state.inputVersion;
          this.context.timeline.showOutgoing();
        }
      } else this.context.refresh(session.id);
    });
    if (!sent) notify(`${failure || "The first message could not be sent."} Review the draft in the new session.`);
  }
}
