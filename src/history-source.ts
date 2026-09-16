import type { Session, ToolDetails } from "./protocol.js";
import type { HistoryOptions, HistoryPage, SearchOptions, StoredEvent, SyncOptions, SyncPage, UserMessagesPage } from "./store.js";

type Epoch = { historyEpoch?: string };
export type HistoryQuery = Epoch & (
  | { operation: "history"; options: HistoryOptions }
  | { operation: "user-messages"; options: Omit<HistoryOptions, "view" | "compact" | "visible"> }
  | { operation: "search"; options: SearchOptions }
  | { operation: "sync"; options: SyncOptions }
  | { operation: "event"; eventId: string }
  | { operation: "tool-details"; toolCallId: string; agentId?: string }
);

export interface HistoryToolResult {
  status: "found" | "missing" | "unavailable";
  tool: ToolDetails | null;
  error?: string;
}
export type HistoryData = HistoryPage | UserMessagesPage | SyncPage | StoredEvent | HistoryToolResult;
export interface HistoryReply {
  historyEpoch: string;
  data: HistoryData;
}
export type HistoryRead = (session: Session, query: HistoryQuery) => Promise<HistoryReply>;

export class HistorySourceError extends Error {
  constructor(
    message: string,
    readonly httpStatus: 403 | 404 | 409 | 429 | 502 | 504,
    readonly code: "history_changed" | "history_unavailable" | "history_busy" = "history_unavailable",
  ) { super(message); }
}

export const HISTORY_REPLY_BUDGET = 640 * 1024;
