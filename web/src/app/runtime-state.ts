import type { Command, CommandResult as Result, Session, Machine, SessionAnnotations } from "../../../src/protocol.ts";
import { SessionInventory, SESSION_PAGE_SIZE, type Session as DisplaySession } from "../domain/model.ts";
import type { ConnectionStatus } from "../shared/connection.ts";
import type { InputMode } from "../features/composer/controller.ts";

export const MAX_PENDING_COMMANDS = 100;
export type Page = "sessions" | "boards" | "machines" | "notifications" | "connections" | "settings";
export type SessionFilter = "all" | "working" | "attention" | "offline";
export interface SessionTarget { id: string; generation: string }
export type Selection = SessionTarget;
export interface NamedSession extends DisplaySession { nativeTitle: string; tags: string[] }
export interface Draft { text: string; mode: InputMode }
export function draftKey(target: SessionTarget) { return `${target.id}\0${target.generation}`; }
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
export interface PendingCommand {
  origin?: "panel";
  command: ComposerCommand;
  status: Result["status"] | "sending";
  clearedVersion?: number;
  preserveDraft?: boolean;
}
export function modelChangePending(state: RuntimeState, target: SessionTarget | null | undefined) {
  return Boolean(target && [...state.pendingCommands.values()].some(record => record.preserveDraft &&
    (record.status === "sending" || record.status === "queued") &&
    record.command.sessionId === target.id && record.command.generation === target.generation));
}
export interface RuntimeState {
  authenticated: boolean;
  authRequired: boolean;
  restoring: boolean;
  authBusy: boolean;
  signingOut: boolean;
  epoch: number;
  authenticating: boolean;
  online: boolean;
  sessions: NamedSession[];
  nativeSessions: Session[];
  machineRegistry: Machine[];
  annotations: Record<string, SessionAnnotations>;
  completionNotices: import("../domain/completion-notifications.ts").CompletionNotice[];
  connectionMessage: string;
  socketStatus: ConnectionStatus;
  selection: Selection | null;
  revision: number;
  inputVersion: number;
  drafts: Map<string, Draft>;
  readResponses: Map<string, string>;
  manualUnread: Set<string>;
  recentSessions: string[];
  forceSessions: boolean;
  syncEvents: boolean;
  syncCommands: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  restoreTimer?: ReturnType<typeof setTimeout>;
  syncPromise: Promise<void> | null;
  syncController: AbortController | null;
  manualRefresh: "" | "queued" | "active";
  syncQueued: boolean;
  sending: boolean;
  controllers: Set<AbortController>;
  pendingCommands: Map<string, PendingCommand>;
  feedbackCommandId: string | null;
  canSend: boolean;
  visibleSessions: number;
  status: SessionFilter;
  starredOnly: boolean;
  machineFilter: string;
  tagFilter: string;
  inventory: SessionInventory;
  confirmation: SessionTarget | null;
  sidebarOpen: boolean;
  sidebarCollapsed: boolean;
  page: Page;
  visibleMachines: number;
  viewVisible: boolean;
}

export function createRuntimeState(): RuntimeState {
  return {
    authenticated: false, authRequired: false, restoring: true, authBusy: false, signingOut: false, epoch: 0,
    authenticating: false, online: false, sessions: [], nativeSessions: [], machineRegistry: [], annotations: {}, completionNotices: [],
    connectionMessage: "Checking saved session", socketStatus: { state: "disconnected", latencyMs: null },
    selection: null, revision: 0, inputVersion: 0, drafts: new Map(), readResponses: new Map(), manualUnread: new Set(), recentSessions: [], forceSessions: true, syncEvents: false,
    syncCommands: false, timer: null, syncPromise: null, syncController: null, manualRefresh: "",
    syncQueued: false, sending: false, controllers: new Set(), pendingCommands: new Map(),
    feedbackCommandId: null, canSend: false, visibleSessions: SESSION_PAGE_SIZE, status: "all", starredOnly: false,
    machineFilter: "all", tagFilter: "",
    inventory: new SessionInventory(), confirmation: null, sidebarOpen: false, sidebarCollapsed: false,
    page: "sessions", visibleMachines: SESSION_PAGE_SIZE,
    viewVisible: document.visibilityState === "visible",
  };
}
