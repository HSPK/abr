import { lifecycleEvent } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { BootstrapData } from "./bootstrap-data.ts";
import { pageCursor } from "./state.ts";

export function applyLiveUpdate(t: TimelineController, source: BootstrapData, refresh: boolean) {
  const { events, users, epoch, highWatermark } = source;
  const liveCursor = pageCursor(events, highWatermark), userCursor = pageCursor(users, highWatermark);
  if (events.hasMore && liveCursor <= t.liveCursor || users.hasMore && userCursor <= t.userCursor) {
    throw new Error("History pagination did not advance");
  }
  const position = t.reading.capture();
  const follows = t.mainTail && t.list.following;
  const continuous = t.mainTail || t.windowReady && t.historyAfter?.newest === t.window.newest &&
    t.historyAfter.cursor >= t.liveCursor;

  const previousCursor = t.liveCursor;
  const previousEpoch = t.historyEpoch;
  const eventTailChanged = t.cached || t.moreEvents !== events.hasMore;
  t.historyEpoch = epoch;
  t.liveCursor = Math.max(t.liveCursor, liveCursor);
  t.userCursor = Math.max(t.userCursor, userCursor);
  t.moreEvents = events.hasMore;
  t.moreSync = events.hasMore || users.hasMore;
  t.sourceRecovered();
  t.rangedHistory ||= events.scanBefore !== undefined;
  t.ui.events.dataset.syncedThrough = String(t.liveCursor);
  t.ui["user-message-markers"].dataset.syncedThrough = String(t.userCursor);
  t.lifecycle.merge(events.events.filter(({ event }) =>
    event.data.agentId === undefined && event.data.parentToolCallId === undefined && lifecycleEvent(event)));
  const liveOldest = t.live.oldest;
  t.live.merge(events.events);
  t.liveEarlier ||= liveOldest !== null && t.live.oldest! > liveOldest;
  const agentsChanged = t.agents.observe(events.events, t.session!.adapter === "extension");
  const detailUpdates = t.detailKey ? events.events.filter(item =>
    ["tool.execution_start", "tool.execution_complete"].includes(item.event.type) && t.callKey(item.event) === t.detailKey) : [];
  if (detailUpdates.length) t.detailEvents.merge(detailUpdates);

  let changed = false;
  if (continuous && !t.loading) {
    const oldest = t.window.oldest;
    changed = t.window.merge(events.events, "newer", follows ? undefined : position.sequence);
    t.hasEarlier ||= oldest !== null && t.window.oldest! > oldest;
    t.historyAfter = { newest: t.window.newest,
      cursor: t.window.newest >= t.live.newest ? t.liveCursor : t.window.newest };
  } else {
    const calls = new Set(t.window.entries.filter(item => item.event.data.toolCallId).map(item => t.callKey(item.event)));
    const updates = events.events.filter(item => item.event.data.toolCallId && calls.has(t.callKey(item.event)));
    for (const update of updates) t.toolUpdates.set(t.callKey(update.event), update);
    changed = updates.length > 0;
  }
  if (users.messages.length) {
    const oldest = t.users.oldest;
    t.users.merge(users.messages);
    t.latestUserSequence = Math.max(t.latestUserSequence, t.users.newest);
    t.usersEarlier ||= oldest !== null && t.users.oldest! > oldest;
    t.paintUsers();
  }
  if (changed || refresh || agentsChanged || eventTailChanged) t.paint(follows);
  if (t.liveCursor !== previousCursor || t.historyEpoch !== previousEpoch) {
    t.onLiveCursorChange?.(t.liveCursor, t.historyEpoch);
  }
  if (detailUpdates.length) {
    const detail = t.refreshToolDialog();
    if (detail) t.loadTool(detail);
  }
}
