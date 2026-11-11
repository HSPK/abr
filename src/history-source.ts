import type { Session, ToolDetails } from "./protocol.js";
import type { HistoryOptions, HistoryPage, SearchOptions, StoredEvent, SyncOptions, SyncPage, UserMessagesPage } from "./store.js";
import type { UserOverview, UserWindow, UserWindowOptions } from "./user-navigation.js";

type Epoch = { historyEpoch?: string };
export type HistoryQuery = Epoch & (
  | { operation: "history"; options: HistoryOptions }
  | { operation: "user-messages"; options: Omit<HistoryOptions, "view" | "compact" | "visible"> }
  | { operation: "search"; options: SearchOptions }
  | { operation: "sync"; options: SyncOptions }
  | { operation: "user-overview" }
  | { operation: "user-window"; options: UserWindowOptions }
  | { operation: "event"; eventId: string; sequence?: number }
  | { operation: "image"; eventId: string; sequence: number; index: number; before?: number }
  | { operation: "tool-details"; toolCallId: string; agentId?: string; eventId?: string }
);

export interface HistoryToolResult {
  status: "found" | "missing" | "unavailable";
  tool: ToolDetails | null;
  error?: string;
}
export type HistoryImageResult = { status: "ready"; mimeType: string; data: string; width: number; height: number } |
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

export const HISTORY_REPLY_BUDGET = 640 * 1024;
