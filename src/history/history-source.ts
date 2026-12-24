import type { Session, ToolDetails } from "../protocol.js";
import { isNativeAdapter } from "../sessions/session-visibility.js";
import type { HistoryOptions, HistoryPage, SearchOptions, StoredEvent, SyncOptions, SyncPage, UserMessagesPage } from "../storage/store.js";
import type { UserOverview, UserWindow, UserWindowOptions } from "./user-navigation.js";

type Epoch = { historyEpoch?: string };
export type HistoryQuery = Epoch & (
  | { operation: "history"; options: HistoryOptions }
  | { operation: "user-messages"; options: Omit<HistoryOptions, "view" | "compact" | "visible"> }
  | { operation: "search"; options: SearchOptions }
  | { operation: "sync"; options: SyncOptions }
  | { operation: "user-overview" }
  | { operation: "user-window"; options: UserWindowOptions }
  | { operation: "event"; eventId: string; sequence?: number; offset?: number }
  | { operation: "image"; eventId: string; sequence: number; index: number; before?: number; offset?: number }
  | { operation: "tool-details"; toolCallId: string; agentId?: string; eventId?: string }
);

export interface HistoryToolResult {
  status: "found" | "missing" | "unavailable";
  tool: ToolDetails | null;
  error?: string;
}
export type HistoryImageResult = { status: "ready"; mimeType: string; data: string; width: number; height: number } |
  { status: "chunk"; mimeType: string; data: string; width: number; height: number; offset: number; byteLength: number } |
  { status: "pending"; before: number };
export type HistoryData = HistoryPage | UserMessagesPage | SyncPage | StoredEvent | HistoryToolResult | UserOverview | UserWindow | HistoryImageResult;
export interface HistoryReply {
  historyEpoch: string;
  data: HistoryData;
}
export type HistoryRead = (session: Session, query: HistoryQuery) => Promise<HistoryReply>;

export class HistorySourceError extends Error {
  constructor(
    message: string,
    readonly httpStatus: 403 | 404 | 409 | 429 | 502 | 504,
    readonly code: "history_changed" | "history_unavailable" | "history_busy" | "history_missing" = "history_unavailable",
  ) { super(message); }
}

export function historyBinding(session: Session): string {
  return JSON.stringify([session.id, session.machineId, session.nativeSessionId, session.adapter, session.generation]);
}

export function historySession(session: Session | undefined): Session {
  if (!session) throw new HistorySourceError("Session is not known", 404);
  if (!isNativeAdapter(session.adapter) || !session.capabilities.read) throw new HistorySourceError("Native history is unavailable for this session", 409);
  return session;
}

export function historyFailure(error: unknown): HistorySourceError {
  return error instanceof HistorySourceError ? error : new HistorySourceError("Native history read failed", 502);
}

export const HISTORY_REPLY_BUDGET = 640 * 1024;
