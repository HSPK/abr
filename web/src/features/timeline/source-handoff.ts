import type { TimelineController } from "./controller.ts";
import type { Session } from "../../domain/model.ts";
import type { MessageDetail, SyncPage, TimelinePage, UserPage } from "./types.ts";
import type { ReadingPosition } from "./reading-view.ts";
import { HISTORY_PAGE, JUMP_PAGE } from "./reading-view.ts";
import { retainReadingWindow } from "./reading-window.ts";
import { historyEpoch, timelinePage, userPage, messageDetail, validObject } from "./history-validation.ts";
import { pageCursor } from "./state.ts";

export function invalidateReads(t: TimelineController) {
  t.version++;
  t.contextController.abort();
  t.contextController = new AbortController();
  t.publication.reset();
  t.reading.cancelPublication();
  t.cancelHistory();
  t.cancelOlderUsers();
  t.messageRecovery.reconnect();
  t.messageArrival.stop();
  t.pendingDetails.clear();
  t.detailQueue = [];
  t.toolRefresh.clear();
  for (const [id, detail] of [...t.fullEvents.values]) if (detail.loading) t.fullEvents.delete(id);
  for (const [id, detail] of [...t.toolDetails.values]) if (detail.loading) t.toolDetails.delete(id);
  cancelAnimationFrame(t.fillFrame);
  cancelAnimationFrame(t.paintFrame);
  t.fillFrame = t.paintFrame = 0;
  t.busy = false;
  if (t.savedView) t.savedView.version = t.version;
}

export function rebind(t: TimelineController, session: Session) {
  invalidateReads(t);
  t.session = { ...session };
  t.cached ||= t.windowReady;
  t.retrySource();
}

export function reloadSource(t: TimelineController) {
  invalidateReads(t);
  t.sourcePending = true;
  t.cached = t.windowReady;
  t.loading = !t.windowReady;
  t.moreSync = false;
  t.render.setRunningEntry(null);
  t.render.closeToolDialog(false);
  t.closeTool();
  t.ui["history-source-notice"].hidden = true;
  t.stateChanged();
  t.onHistoryReset?.();
}

function resetSourceData(t: TimelineController, epoch: string | null) {
  t.cancelHistory();
  t.historyBefore = t.historyAfter = null;
  if (epoch !== t.historyEpoch) {
    if (t.navigationEnabled) t.navigation.clear(true, { preserveView: true });
    t.historyPages.clear();
    t.lifecycle.clear();
    t.fullEvents.clear();
    t.toolDetails.clear();
    t.toolUpdates.clear();
    t.agents.clear();
    t.list.invalidateItems();
    t.userList.invalidateItems();
  }
  t.messageRecovery.clear();
  t.activeSequence = t.pendingJump = null;
  t.currentUser = null;
}

interface PreparedWindow {
  page: TimelinePage;
  position: ReadingPosition;
  activeSequence: number | null;
  detail?: MessageDetail;
  missing?: boolean;
}

async function prepareWindow(t: TimelineController, tail: TimelinePage, epoch: string | null, signal: AbortSignal,
  current: () => boolean): Promise<PreparedWindow | null> {
  const session = t.session!;
  const position = t.reading.capture();
  const fallback = () => ({ page: tail, position: { ...position, follow: true, anchor: null }, activeSequence: null, missing: true });
  if (position.follow) return { page: retainReadingWindow(t, tail, epoch, true) ?? tail, position, activeSequence: null };
  let sequence = position.epoch === epoch ? position.sequence : undefined;
  let detail: MessageDetail | undefined;
  const present = position.eventId ? tail.events.find(entry => entry.event.id === position.eventId)
    : tail.events.find(entry => entry.sequence === sequence);
  if (present) sequence = present.sequence;
  else if (position.eventId && position.epoch !== epoch) {
    try {
      detail = messageDetail(await t.request<MessageDetail>(
        t.path(`events/${encodeURIComponent(position.eventId)}`, epoch), { signal }), position.eventId, session, epoch);
      sequence = detail.sequence;
    } catch (error) {
      if (validObject(error) && error.status === 404 && error.code !== "history_changed") return fallback();
      throw error;
    }
  }
  if (!current()) return null;
  if (sequence === undefined) return fallback();
  let page = tail;
  if (!present) {
    const suffix = `compact=true&visible=true&limit=${JUMP_PAGE}${t.scope()}`;
    const [older, newer] = await Promise.all([
      t.request(t.path(`events?before=${sequence}&${suffix}`, epoch), { signal }),
      t.request(t.path(`events?after=${sequence - 1}&${suffix}`, epoch), { signal }),
    ]);
    if (!current()) return null;
    const before = timelinePage(older, session, epoch), after = timelinePage(newer, session, epoch);
    if (!after.events.some(entry => entry.sequence === sequence &&
        (!position.eventId || entry.event.id === position.eventId))) return fallback();
    page = timelinePage({ ...after, events: [...before.events, ...after.events], hasEarlier: before.hasEarlier,
      oldestCursor: before.oldestCursor ?? after.oldestCursor, scanBefore: before.scanBefore }, session, epoch);
  }
  const entry = page.events.find(item => item.sequence === sequence)!;
  if (!detail && entry.event.data.contentTruncated && ["user.message", "assistant.message"].includes(entry.event.type) &&
      !(epoch === t.historyEpoch && t.fullEvents.peek(entry.event.id)?.event)) {
    const offset = `?sequence=${sequence}`;
    detail = messageDetail(await t.request<MessageDetail>(
      t.path(`events/${encodeURIComponent(entry.event.id)}${offset}`, epoch), { signal }), entry.event.id, session, epoch);
    if (!current()) return null;
    if (detail.sequence !== sequence) throw Object.assign(new Error("Native reading position changed"), { code: "history_changed" });
  }
  const anchor = position.anchor ?? { key: `event:${entry.event.id}`, offset: 0 };
  const selected = position.selectedId ? page.events.find(item => item.event.id === position.selectedId) : undefined;
  return { page, position: { ...position, anchor, sequence }, activeSequence: selected?.sequence ?? null, detail };
}

export async function bootstrap(t: TimelineController, version: number, signal: AbortSignal) {
  const session = t.session!;
  let source: SyncPage | null = null;
  if (session.adapter === "extension") {
    let legacy = false;
    source = await t.request<SyncPage>(t.path(`bootstrap?limit=${JUMP_PAGE}`, null), { signal }).catch(error => {
      if (validObject(error) && error.kind === "http" && error.status === 404) { legacy = true; return null; }
      throw error;
    });
    if (!legacy && !source) throw new Error("Invalid initial timeline response");
  }
  if (!t.active(version)) return;
  let events: TimelinePage, users: UserPage;
  let epoch = historyEpoch(source ?? {}, null);
  if (source) {
    epoch = historyEpoch(source.events, epoch);
    epoch = historyEpoch(source.users, epoch);
    events = timelinePage(source.events, session, epoch);
    users = userPage(source.users, session, epoch);
  } else {
    const [rawEvents, rawUsers] = await Promise.all([
      t.request(t.path(`events?tail=true&visible=true&compact=true&limit=${HISTORY_PAGE}${t.scope()}`, null), { signal }),
      session.adapter === "extension" ? t.request(t.path("user-messages?tail=true&limit=1000", null), { signal })
        : Promise.resolve({ messages: [], cursor: 0, hasEarlier: false, hasMore: false }),
    ]);
    if (!t.active(version)) return;
    events = timelinePage(rawEvents, session, null);
    users = userPage(rawUsers, session, historyEpoch(events, null));
    epoch = historyEpoch(users, historyEpoch(events, null));
    timelinePage(events, session, epoch);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const prepared = await prepareWindow(t, events, epoch, signal, () => Boolean(t.active(version)));
    if (!prepared || !t.active(version)) return;
    if (prepared.position.revision !== t.reading.revision) continue;
    const commit = () => {
      if (!t.active(version)) return;
      if (prepared.position.revision !== t.reading.revision) { t.onHistoryReset?.(); return; }
      resetSourceData(t, epoch);
      t.historyEpoch = epoch;
      t.sourcePending = false;
      t.sourceRecovered();
      t.rangedHistory = events.scanBefore !== undefined;
      t.live.replace(events.events);
      t.liveEarlier = events.hasEarlier;
      t.liveCursor = pageCursor(events, source?.highWatermark);
      t.users.replace(users.messages);
      t.userCursor = session.adapter === "extension" ? pageCursor(users, source?.highWatermark) : t.liveCursor;
      t.latestUserSequence = t.users.newest;
      t.usersEarlier = users.hasEarlier;
      t.booted = t.usersBooted = true;
      t.moreSync = events.hasMore || users.hasMore;
      t.validatePage(events);
      if (prepared.detail?.event) t.fullEvents.set(prepared.detail.event.id, prepared.detail);
      t.reading.commit(prepared.page, { follow: prepared.position.follow, anchor: prepared.position.anchor,
        anchorSequence: prepared.position.sequence, activeSequence: prepared.activeSequence });
      t.paintUsers(true);
      t.stateChanged();
      t.scheduleOlderUsers();
      t.fillViewport();
      if (prepared.missing) t.notify("The previous reading position is no longer available in native history. Showing the current messages.");
      if (!t.busy) t.onHistoryReset?.();
    };
    t.reading.publish(commit, { version, revision: prepared.position.revision, superseded: () => t.onHistoryReset?.() });
    return;
  }
  t.onHistoryReset?.();
}
