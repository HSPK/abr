import type {
  TimelineEntry, TimelineItem, TimelineAgentsSnapshot, BridgeEvent, ToolView, UserMessageItem,
} from "../../domain/model.ts";

export interface TimelineUI {
  events: HTMLElement;
  "history-empty": HTMLElement;
  "history-source-notice": HTMLElement;
  "history-source-message": HTMLElement;
  "history-source-retry": HTMLButtonElement;
  "history-status-retry": HTMLButtonElement;
  "history-progress": HTMLElement;
  "history-footer": HTMLElement;
  "history-loading": HTMLElement;
  "history-syncing": HTMLElement;
  "user-message-markers": HTMLElement;
  "user-index-empty": HTMLElement;
  "user-message-rail": HTMLElement;
  "user-overview": HTMLElement;
  "user-index-panel": HTMLElement;
  "user-index-search": HTMLInputElement;
  "user-index-close": HTMLButtonElement;
  "user-message-preview": HTMLElement;
  "user-preview-time": HTMLElement;
  "user-preview-text": HTMLElement;
  "workspace-menu-toggle": HTMLButtonElement;
}
export interface MarkerTime { label: string; dateTime?: string }
export interface MarkerActions {
  jump: (sequence: number) => void;
  preview: (element: HTMLElement, item: UserMessageItem) => void;
  hide: () => void;
}
export interface TimelineRenderer {
  isRunning: () => boolean;
  setRunningEntry: (key: string | null) => void;
  isRunningEntry: (key: string) => boolean;
  event: (item: TimelineItem, existing: HTMLElement | null) => HTMLElement;
  setEventActive?: (element: HTMLElement | null, active: boolean) => void;
  disposeEvent: (element: HTMLElement) => void;
  toolWidth: (name: string) => number;
  anchorElement: (item: TimelineItem, element: HTMLElement) => Element | null | undefined;
  clearToolMeasurements: () => void;
  selectedTool: () => TimelineItem | null | undefined;
  toolDataVisible: () => boolean;
  closeToolDialog: (restoreFocus?: boolean) => void;
  updateToolDialog: (item: TimelineItem) => void;
  safe: (value: unknown) => string;
  marker: (item: UserMessageItem & { time: MarkerTime }, existing: HTMLElement | null, actions: MarkerActions) => HTMLElement;
}
export interface TimelineRequestOptions { signal?: AbortSignal; timeoutMs?: number }
export type TimelineRequest = <T = unknown>(path: string, options?: TimelineRequestOptions) => Promise<T | null>;
export interface TimelineOptions {
  ui: TimelineUI;
  request: TimelineRequest;
  render: TimelineRenderer;
  notify: (message: string) => void;
  onError: (error: unknown, options?: { handledLocally?: boolean }) => void;
  onChange?: () => void;
  onLoadingChange?: () => void;
  onHistoryReset?: () => void;
  onAgentsChange?: (snapshot: TimelineAgentsSnapshot) => void;
  onLiveCursorChange?: (cursor: number, epoch: string | null) => void;
  navigation?: boolean;
  hideToolCalls?: boolean;
  outbox?: import("./outbox.ts").Outbox;
}
export interface HistorySource { historyEpoch?: unknown }
export interface TimelinePage extends HistorySource, Record<string, unknown> {
  events: TimelineEntry[];
  hasMore: boolean;
  hasEarlier: boolean;
  cursor: number;
  oldestCursor: number | null;
  highWatermark?: number;
  scanBefore?: number;
}
export interface UserPage extends HistorySource, Record<string, unknown> {
  messages: UserMessageItem[];
  hasMore: boolean;
  hasEarlier: boolean;
  cursor: number;
  highWatermark?: number;
  scanBefore?: number;
}
export interface SyncPage extends HistorySource {
  events: TimelinePage;
  users: UserPage;
  highWatermark?: number;
}
export interface MessageDetail extends HistorySource {
  event?: BridgeEvent;
  sequence?: number;
  error?: string;
  loading?: boolean;
  failures?: number;
  retryAt?: number;
  sourceMissing?: boolean;
}
export interface ToolDetailResponse extends HistorySource { status: string; tool?: ToolView; error?: string }
export interface ToolDetail {
  revision: string;
  version: number;
  loading: boolean;
  tool?: ToolView;
  error?: string;
}
