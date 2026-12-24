import { isNativeAdapter } from "../../../../src/sessions/session-visibility.ts";
import { lifecycleEvent, type TimelineEntry } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { BootstrapData } from "./bootstrap-data.ts";
import { pageCursor } from "./state.ts";

// While reading history, many live batches can arrive against the same immutable window.
const windowCalls = new WeakMap<readonly TimelineEntry[], { merge: boolean; keys: Set<string> }>();
function historicalCalls(t: TimelineController) {
  const { entries } = t.window;
  const merge = isNativeAdapter(t.session!.adapter);
  const cached = windowCalls.get(entries);
  if (cached?.merge === merge) return cached.keys;
  const keys = new Set<string>();
  for (const { event } of entries) if (event.data.toolCallId) keys.add(t.callKey(event));
  windowCalls.set(entries, { merge, keys });
  return keys;
}

export function applyLiveUpdate(t: TimelineController, source: BootstrapData, refresh: boolean) {
  const { events, users, epoch, highWatermark } = source;
  refresh ||= t.preview?.id !== source.preview?.id || t.preview?.revision !== source.preview?.revision;
  t.preview = source.preview;
  const liveCursor = pageCursor(events, highWatermark), userCursor = pageCursor(users, highWatermark);
  if (events.hasMore && liveCursor <= t.liveCursor || users.hasMore && userCursor <= t.userCursor) {
    throw new Error("History pagination did not advance");
  }
  const follows = t.mainTail && t.list.following;
  const continuous = t.mainTail || t.windowReady && t.historyAfter?.newest === t.window.newest &&
    t.historyAfter.cursor >= t.liveCursor;
  const append = continuous && !t.loading;
  const entries = events.events;
  const anchor = append && !follows && entries.length ? t.reading.capture().sequence : undefined;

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
  const messages = t.ui.events.dataset, markers = t.ui["user-message-markers"].dataset;
  const liveThrough = String(t.liveCursor), userThrough = String(t.userCursor);
  if (messages.syncedThrough !== liveThrough) messages.syncedThrough = liveThrough;
  if (markers.syncedThrough !== userThrough) markers.syncedThrough = userThrough;

  let lifecycle = source.lifecycle, detailUpdates: TimelineEntry[] | undefined;
  let calls: Set<string> | undefined;
  let hasAgents = false, changed = false;
  for (const entry of entries) {
    const { event } = entry, { data, type } = event;
    // A subagent lifecycle event can identify its launch without an agent ID.
    hasAgents ||= data.agentId !== undefined || type.startsWith("subagent.");
    if (!source.lifecycle && data.agentId === undefined && data.parentToolCallId === undefined && lifecycleEvent(event)) {
      (lifecycle ??= []).push(entry);
    }
    const detail = t.detailKey && (type === "tool.execution_start" || type === "tool.execution_complete");
    const overlay = !append && data.toolCallId;
    if (!detail && !overlay) continue;
    const key = t.callKey(event);
    if (detail && key === t.detailKey) (detailUpdates ??= []).push(entry);
    if (overlay && (calls ??= historicalCalls(t)).has(key)) {
      t.toolUpdates.set(key, entry);
      changed = true;
    }
  }
  if (lifecycle?.length) t.lifecycle.merge(lifecycle);
  const previousLive = t.live.entries;
  if (entries.length) {
    const liveOldest = t.live.oldest;
    t.live.merge(entries);
    t.liveEarlier ||= liveOldest !== null && t.live.oldest! > liveOldest;
  }
  const agentsChanged = hasAgents && t.agents.observe(entries, isNativeAdapter(t.session!.adapter));
  if (detailUpdates) t.detailEvents.merge(detailUpdates);

  if (append) {
    if (entries.length) {
      const window = t.window, live = t.live;
      // Full growth rules out replacements and trimming. With the same rows and
      // room for the batch, even a paused reader's anchor cannot affect the merge.
      if (live.entries.length === previousLive.length + entries.length &&
          live.weigh === window.weigh && live.entries.length <= window.limit && live.weight <= window.maxWeight &&
          (previousLive === window.entries || previousLive.length === window.entries.length &&
            previousLive.every((entry, i) => entry === window.entries[i]))) {
        window.restore(live);
        changed = true;
      } else {
        const oldest = window.oldest;
        changed = window.merge(entries, "newer", anchor);
        t.hasEarlier ||= oldest !== null && window.oldest! > oldest;
      }
    }
    t.historyAfter = { newest: t.window.newest,
      cursor: t.window.newest >= t.live.newest ? t.liveCursor : t.window.newest };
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
  if (detailUpdates) {
    const detail = t.refreshToolDialog();
    if (detail) t.loadTool(detail);
  }
}
