import type {
  AgentDirectory, Session, TimelineEntry, TimelineItem, BridgeEvent, ToolView, UserMessageItem,
} from "../../domain/model.ts";
import type { OrderedWindow, BoundedCache, Direction } from "./state.ts";
import type { ReadingAnchor, VirtualList } from "./virtual-list.ts";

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
  setRunningEntry: (key: string | null) => void;
  isRunningEntry: (key: string) => boolean;
  event: (item: TimelineItem, existing: HTMLElement | null) => HTMLElement;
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
  navigation?: boolean;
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
export interface TimelineState {
  ui: TimelineUI;
  request: TimelineRequest;
  render: TimelineRenderer;
  notify: TimelineOptions["notify"];
  onError: TimelineOptions["onError"];
  onChange: TimelineOptions["onChange"];
  onHistoryReset: TimelineOptions["onHistoryReset"];
  session: Session | null;
  historyEpoch: string | null;
  sourceUnavailable: boolean;
  cached: boolean;
  cacheAt: number;
  lastSourceReset: number;
  mobile: MediaQueryList;
  window: OrderedWindow<TimelineEntry>;
  live: OrderedWindow<TimelineEntry>;
  users: OrderedWindow<UserMessageItem>;
  lifecycle: OrderedWindow<TimelineEntry>;
  fullEvents: BoundedCache<string, MessageDetail>;
  historyPages: BoundedCache<string, TimelinePage>;
  toolDetails: BoundedCache<string, ToolDetail>;
  agents: AgentDirectory;
  detailEvents: OrderedWindow<TimelineEntry>;
  detailKey: string | null;
  detailBase: TimelineItem | null;
  detailAgentKey: string | null;
  toolUpdates: Map<string, TimelineEntry>;
  pendingDetails: Map<string, boolean>;
  toolRefresh: Map<string, TimelineItem>;
  detailQueue: { key: string; run: () => Promise<void>; version: number }[];
  detailActive: number;
  version: number;
  liveCursor: number;
  userCursor: number;
  visible: boolean;
  savedView: {
    version: number; anchor: ReadingAnchor | null; follow: boolean;
    userAnchor: ReadingAnchor | null; userFollow: boolean; indexOpen: boolean;
  } | null;
  mainTail: boolean;
  viewRevision: number;
  contextController: AbortController;
  list: VirtualList<TimelineItem>;
  userList: VirtualList<UserMessageItem>;
  busy: boolean;
  syncPending: boolean;
  loading: boolean;
  filling: boolean;
  booted: boolean;
  windowReady: boolean;
  usersBooted: boolean;
  usersEarlier: boolean;
  hasEarlier: boolean;
  liveEarlier: boolean;
  moreSync: boolean;
  restoringView: boolean;
  indexOpen: boolean;
  fillDirection: Direction | null;
  fillCursor: string | null;
  fillFrame: number;
  paintFrame: number;
  pendingJump: number | null;
  activeSequence: number | null;
  currentUser: UserMessageItem | null;
  latestUserSequence: number;
  historySequence: number | undefined;
  historyNavigation: boolean;
  historyDirection: Direction | null;
  historyRevision: number;
  historyLatency: number;
  historyController: AbortController | null;
  scrollVelocity: number;
  scrollSample: { top: number; direction?: Direction | null; at: number } | null;
}
