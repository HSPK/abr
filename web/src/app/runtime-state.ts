import type { Command, CommandResult as Result, Session, Machine, SessionAnnotations } from "../../../src/protocol.ts";
import { SessionInventory, SESSION_PAGE_SIZE, type Session as DisplaySession } from "../domain/model.ts";
import type { ConnectionStatus } from "../shared/connection.ts";
import type { InputMode } from "../features/composer/controller.ts";
import type { SessionAge, SessionSort } from "../domain/session-recency.ts";

export const MAX_PENDING_COMMANDS = 100;
export type Page = import("./state.ts").WorkspacePage;
export type SessionFilter = "all" | "working" | "attention" | "offline";
export interface SessionTarget { id: string; generation: string }
export type Selection = SessionTarget;
export interface NamedSession extends DisplaySession { nativeTitle: string; tags: string[] }
export interface Draft { text: string; mode?: InputMode | undefined }
export function draftKey(target: SessionTarget) { return `${target.id}\0${target.generation}`; }
export type PromptModel = NonNullable<Extract<Command, { kind: "prompt" }>["model"]>;
export function selectPromptModel(state: RuntimeState, target: SessionTarget, model: PromptModel, name: string) {
  const key = draftKey(target);
  state.promptModels.delete(key);
  state.promptModels.set(key, { model, name });
  if (state.promptModels.size > 64) state.promptModels.delete(state.promptModels.keys().next().value!);
}
export function restoreDraft(drafts: Map<string, Draft>, target: SessionTarget, previous?: SessionTarget) {
  if (!drafts.size) return;
  const key = draftKey(target);
  const preferred = previous?.id === target.id ? draftKey(previous) : undefined;
  const source = preferred && drafts.has(preferred) ? preferred : drafts.has(key) ? key :
    [...drafts.keys()].reverse().find(candidate => candidate.slice(0, candidate.lastIndexOf("\0")) === target.id);
  if (!source) return;
  const draft = drafts.get(source)!;
  if (source !== key) drafts.set(key, draft);
  for (const candidate of drafts.keys()) {
    if (candidate !== key && candidate.slice(0, candidate.lastIndexOf("\0")) === target.id) drafts.delete(candidate);
  }
  return draft;
}
export type ComposerCommand = Exclude<Command, { kind: "respond" | "message" }>;
export interface PendingCommand<T extends ComposerCommand = ComposerCommand> {
  origin?: "message-edit" | "session-launch";
  readonly command: Readonly<T>;
  readonly inputBytes: number;
  status: Result["status"] | "sending";
  clearedVersion?: number;
  preserveDraft?: boolean;
  unconfirmedChecks?: number;
  unconfirmedSettled?: boolean;
}

/** Measure the immutable payload once; receipt status and draft metadata stay mutable. */
export function pendingCommand<T extends ComposerCommand>(command: T, options: Pick<PendingCommand, "origin" | "preserveDraft"> = {}): PendingCommand<T> {
  if (command.kind === "prompt" && command.attachments) {
    for (const image of command.attachments) Object.freeze(image);
    Object.freeze(command.attachments);
  }
  return { command: Object.freeze(command), inputBytes: JSON.stringify(command).length * 2, status: "sending", ...options };
}

/** Sum the bounded command count without encoding existing text or image data again. */
export function pendingInputBytes(pending: ReadonlyMap<string, PendingCommand>, candidate: PendingCommand) {
  let bytes = candidate.inputBytes;
  for (const record of pending.values()) bytes += record.inputBytes;
  return bytes;
}

export function modelChangePending(state: RuntimeState, target: SessionTarget | null | undefined) {
  if (!target) return false;
  for (const record of state.pendingCommands.values()) if (record.preserveDraft &&
      (record.status === "sending" || record.status === "queued") &&
      record.command.sessionId === target.id && record.command.generation === target.generation) return true;
  return false;
}
export type RuntimeState = ReturnType<typeof createRuntimeState> & { restoreTimer?: ReturnType<typeof setTimeout> };

/** Infer mutable state from its defaults, widening empty and nullable values. */
export function createRuntimeState() {
  return {
    authenticated: false, authRequired: false, restoring: true, authBusy: false, signingOut: false, epoch: 0,
    authenticating: false, online: false, sessions: [] as NamedSession[], nativeSessions: [] as Session[],
    machineRegistry: [] as Machine[], annotations: {} as Record<string, SessionAnnotations>,
    connectionMessage: "Connecting", socketStatus: { state: "disconnected", latencyMs: null } as ConnectionStatus,
    selection: null as Selection | null, revision: 0, inputVersion: 0,
    drafts: new Map<string, Draft>(),
    recentSessions: [] as string[], forceSessions: true, syncCommands: false,
    timer: null as ReturnType<typeof setTimeout> | null,
    syncPromise: null as Promise<void> | null, syncController: null as AbortController | null,
    manualRefresh: "" as "" | "queued" | "active", syncQueued: false, sending: null as PendingCommand | null,
    controllers: new Set<AbortController>(), pendingCommands: new Map<string, PendingCommand>(),
    promptModels: new Map<string, { model: PromptModel; name: string }>(),
    feedbackCommandId: null as string | null, canSend: false, visibleSessions: SESSION_PAGE_SIZE, status: "all" as SessionFilter,
    starredOnly: false, machineFilter: "all", tagFilter: "", sessionAge: "all" as SessionAge, sessionSort: "manual" as SessionSort,
    inventory: new SessionInventory(), sidebarOpen: false, sidebarCollapsed: false,
    page: "sessions" as Page, visibleMachines: SESSION_PAGE_SIZE,
    viewVisible: document.visibilityState === "visible",
  };
}
