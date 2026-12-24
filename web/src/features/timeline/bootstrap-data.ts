import { isNativeAdapter } from "../../../../src/sessions/session-visibility.ts";
import { livePreviewSchema } from "../../../../src/protocol/navigation-protocol.ts";
import { lifecycleEvent, type Session, type UserMessageItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { SyncPage, TimelinePage, TimelineRequest, UserPage } from "./types.ts";
import { historyEpoch, timelinePage, userPage, validObject } from "./history-validation.ts";
import { JUMP_PAGE } from "./reading-view.ts";
import { pageCursor } from "./state.ts";

type TimelineEntry = TimelinePage["events"][number];
export type BootstrapData = {
  preview?: SyncPage["preview"];
  epoch: string | null;
  events: TimelinePage;
  users: UserPage;
  highWatermark: SyncPage["highWatermark"];
  lifecycle?: TimelineEntry[];
};

function rootLifecycle({ event }: TimelineEntry) {
  return event.data.agentId === undefined && event.data.parentToolCallId === undefined && lifecycleEvent(event);
}

export function validateBootstrap(source: SyncPage, session: Session, expected: string | null = null, initialized = false): BootstrapData {
  if (!validObject(source) || !validObject(source.events) || !validObject(source.users) ||
      source.highWatermark !== undefined && (!Number.isSafeInteger(source.highWatermark) || source.highWatermark < 0)) {
    throw new Error("Invalid initial timeline response");
  }
  let epoch = historyEpoch(source, expected, initialized);
  epoch = historyEpoch(source.events, epoch, initialized);
  epoch = historyEpoch(source.users, epoch, initialized);
  const lifecycle: TimelineEntry[] = [];
  const events = timelinePage(source.events, session, epoch, entry => {
    if (rootLifecycle(entry)) lifecycle.push(entry);
  });
  const preview = source.preview && livePreviewSchema.parse(source.preview);
  if (preview && (session.adapter !== "claude" || preview.generation !== session.generation)) throw new Error("Invalid live preview");
  return { epoch, events, users: userPage(source.users, session, epoch), highWatermark: source.highWatermark, lifecycle, preview };
}

export const responseRevision = (session: Session) => JSON.stringify([session.lastResponse?.id, session.lastResponse?.completed]);

export async function readBootstrap(request: TimelineRequest, session: Session, signal: AbortSignal) {
  let legacy = false;
  const source = await request<SyncPage>(`/api/sessions/${encodeURIComponent(session.id)}/bootstrap?limit=${JUMP_PAGE}&excludeSubagents=true&deferActivity=true`,
    { signal }).catch(error => {
    if (validObject(error) && error.kind === "http" && error.status === 404) { legacy = true; return null; }
    throw error;
  });
  signal.throwIfAborted();
  if (legacy) return null;
  if (!source) throw new Error("Invalid initial timeline response");
  return validateBootstrap(source, session);
}

export class BootstrapIntent {
  private readonly controller = new AbortController();
  private readonly expiry = setTimeout(() => this.cancel(), 1000);
  private result?: ReturnType<typeof readBootstrap>;
  readonly id: string;
  private readonly generation: string;
  private readonly revision: string;
  constructor(request: TimelineRequest, session: Session) {
    this.id = session.id;
    this.generation = session.generation;
    this.revision = responseRevision(session);
    this.result = readBootstrap(request, session, this.controller.signal);
    // An abandoned press has no reader to handle a rejection.
    void this.result.catch(() => this.cancel());
  }
  matches(session: Session) {
    return !!this.result && this.id === session.id && this.generation === session.generation &&
      this.revision === responseRevision(session);
  }
  cancel() {
    clearTimeout(this.expiry);
    this.result = undefined;
    this.controller.abort();
  }
  take(session: Session, signal: AbortSignal) {
    const result = this.result;
    if (!result || !this.matches(session) || signal.aborted) {
      this.cancel();
      return;
    }
    clearTimeout(this.expiry);
    this.result = undefined;
    const abort = () => this.cancel();
    signal.addEventListener("abort", abort, { once: true });
    return result.finally(() => signal.removeEventListener("abort", abort));
  }
}

// A live append replaces the array, but keeps the exact first row until it is trimmed.
const userScans = new WeakMap<UserMessageItem | readonly UserMessageItem[], {
  sessionId: string; generation: string; epoch: string; before: number;
}>();
export function bootstrapUserBoundary(t: TimelineController) {
  const rows = t.users.entries;
  const scan = userScans.get(rows[0] ?? rows);
  return scan && scan.epoch === t.historyEpoch && scan.sessionId === t.session?.id &&
    scan.generation === t.session?.generation ? scan.before : undefined;
}

export function seedBootstrap(t: TimelineController, source: BootstrapData) {
  const { events, users, epoch } = source;
  t.historyEpoch = epoch;
  t.preview = source.preview;
  t.sourcePending = false;
  t.sourceRecovered();
  t.rangedHistory = events.scanBefore !== undefined;
  // Both bootstrap paths validate strict sequence order. Reuse the page unless restore needs to trim it.
  const weight = events.events.reduce((total, entry) => total + t.live.weigh(entry), 0);
  t.live.restore({ entries: events.events, weight });
  t.liveEarlier = events.hasEarlier;
  t.liveCursor = pageCursor(events, source.highWatermark);
  t.users.replace(users.messages);
  t.userCursor = isNativeAdapter(t.session!.adapter) ? pageCursor(users, source.highWatermark) : t.liveCursor;
  t.latestUserSequence = t.users.newest;
  const trimmed = t.users.entries.length < users.messages.length;
  t.usersEarlier = users.hasEarlier || trimmed;
  const before = users.scanBefore;
  if (epoch && users.hasEarlier && !trimmed && before !== undefined && Number.isSafeInteger(before) &&
      before >= 1 && before <= (t.users.oldest ?? t.userCursor + 1)) {
    const rows = t.users.entries;
    userScans.set(rows[0] ?? rows, { sessionId: t.session!.id, generation: t.session!.generation, epoch, before });
  }
  t.booted = t.usersBooted = true;
  t.moreEvents = events.hasMore;
  t.moreSync = events.hasMore || users.hasMore;
  // Legacy bootstrap validates the pages separately, without collecting lifecycle rows.
  t.lifecycle.merge(source.lifecycle ?? events.events.filter(rootLifecycle));
}
