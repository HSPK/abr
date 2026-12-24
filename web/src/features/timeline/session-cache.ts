import { isNativeAdapter } from "../../../../src/sessions/session-visibility.ts";
import { BoundedCache, estimatedBytes } from "./state.ts";
import type { TimelineController } from "./controller.ts";
import type { MessageDetail } from "./types.ts";
import type { Session } from "../../domain/model.ts";
import { responseRevision } from "./bootstrap-data.ts";

const binding = (session: Session) => JSON.stringify([session.id, isNativeAdapter(session.adapter) ? null : session.generation]);
const maximumEntry = 16 * 1024 * 1024;
const lifetime = 60 * 60 * 1000;
const capture = (timeline: TimelineController) => {
  let weight = timeline.window.weight + timeline.live.weight + timeline.users.weight + timeline.lifecycle.weight;
  if (weight > maximumEntry) return;
  const fullEvents = { values: new Map<string, MessageDetail>(), weights: new Map<string, number>(),
    weight: 0, weigh: timeline.fullEvents.weigh };
  for (const [id, value] of timeline.fullEvents.values) {
    if (!value.event || value.loading) continue;
    const bytes = timeline.fullEvents.weights.get(id)!;
    weight += bytes;
    if (weight > maximumEntry) return;
    fullEvents.values.set(id, value);
    fullEvents.weights.set(id, bytes);
    fullEvents.weight += bytes;
  }
  const metadata = {
    at: timeline.cacheAt || Date.now(), historyEpoch: timeline.historyEpoch,
    responseRevision: responseRevision(timeline.session!),
    runningTurnBinding: timeline.runningTurnBinding,
    sourcePending: timeline.sourcePending,
    sourceUnavailable: timeline.sourceUnavailable,
    agents: [...timeline.agents.records], launches: [...timeline.agents.launches], launchIds: [...timeline.agents.launchIds],
    agentVersion: timeline.agents.version,
    liveCursor: timeline.liveCursor, userCursor: timeline.userCursor,
    historyBefore: timeline.historyBefore, historyAfter: timeline.historyAfter, rangedHistory: timeline.rangedHistory,
    hasEarlier: timeline.hasEarlier, liveEarlier: timeline.liveEarlier, usersEarlier: timeline.usersEarlier,
    usersBooted: timeline.usersBooted, moreSync: timeline.moreSync, moreEvents: timeline.moreEvents,
    activeSequence: timeline.activeSequence, latestUserSequence: timeline.latestUserSequence,
    follow: timeline.savedView?.follow ?? (timeline.mainTail && timeline.list.following),
    anchor: timeline.savedView?.anchor ?? timeline.list.anchor(),
    heights: [...timeline.list.heights],
    width: timeline.list.layoutWidth,
  };
  weight += estimatedBytes(metadata);
  if (weight > maximumEntry) return;
  return { ...metadata, events: timeline.window.snapshot(), live: timeline.live.snapshot(), users: timeline.users.snapshot(),
    lifecycle: timeline.lifecycle.snapshot(), fullEvents, weight };
};
type Snapshot = NonNullable<ReturnType<typeof capture>>;

export class SessionCache {
  readonly entries = new BoundedCache<string, Snapshot>(12, { maxWeight: 128 * 1024 * 1024, weigh: snapshot => snapshot.weight });
  clear() { this.entries.clear(); }
  has(session: Session) { return this.entries.values.has(binding(session)); }
  forget(session: Session) { this.entries.delete(binding(session)); }
  remember(timeline: TimelineController) {
    if (!timeline.session || !timeline.booted || !timeline.windowReady || !timeline.historyEpoch) return;
    const snapshot = capture(timeline);
    if (snapshot) this.entries.set(binding(timeline.session), snapshot);
  }
  restore(timeline: TimelineController, session: Session) {
    const key = binding(session), saved = this.entries.peek(key);
    if (!saved) return false;
    this.entries.delete(key);
    if (Date.now() - saved.at > lifetime) return false;
    timeline.historyEpoch = saved.historyEpoch;
    timeline.sourcePending = saved.sourcePending || isNativeAdapter(session.adapter) && saved.responseRevision !== responseRevision(session);
    timeline.sourceUnavailable = saved.sourceUnavailable;
    timeline.runningTurnBinding = saved.runningTurnBinding;
    timeline.window.restore(saved.events); timeline.live.restore(saved.live); timeline.users.restore(saved.users);
    timeline.lifecycle.restore(saved.lifecycle);
    const details = timeline.fullEvents, savedDetails = saved.fullEvents;
    // Snapshots are consumed once; a cleared cache can take ownership in LRU order.
    if (!details.values.size && details.weigh === savedDetails.weigh &&
        savedDetails.values.size <= details.limit && savedDetails.weight <= details.maxWeight) {
      details.values = savedDetails.values;
      details.weights = savedDetails.weights;
      details.weight = savedDetails.weight;
    } else {
      for (const [id, value] of savedDetails.values) details.set(id, value);
    }
    timeline.agents.records = new Map(saved.agents); timeline.agents.launches = new Map(saved.launches);
    timeline.agents.launchIds = new Set(saved.launchIds); timeline.agents.version = saved.agentVersion;
    timeline.liveCursor = saved.liveCursor; timeline.userCursor = saved.userCursor;
    timeline.historyBefore = saved.historyBefore; timeline.historyAfter = saved.historyAfter; timeline.rangedHistory = saved.rangedHistory;
    timeline.hasEarlier = saved.hasEarlier; timeline.liveEarlier = saved.liveEarlier; timeline.usersEarlier = saved.usersEarlier;
    timeline.usersBooted = saved.usersBooted; timeline.moreSync = saved.moreSync;
    timeline.moreEvents = saved.moreEvents;
    timeline.activeSequence = saved.activeSequence; timeline.latestUserSequence = saved.latestUserSequence;
    timeline.booted = timeline.windowReady = timeline.cached = true;
    timeline.cacheAt = saved.at;
    timeline.loading = false; timeline.mainTail = saved.follow;
    if ((saved.heights.length || timeline.list.heights.size) && saved.width === timeline.ui.events.clientWidth) {
      timeline.list.heights = new Map(saved.heights);
    }
    timeline.paint(saved.follow, saved.anchor);
    timeline.paintUsers();
    if (!timeline.visible) timeline.savedView = { version: timeline.version, follow: saved.follow, anchor: saved.anchor,
      indexOpen: false };
    return true;
  }
}
