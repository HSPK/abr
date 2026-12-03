import { BoundedCache, estimatedBytes } from "./state.ts";
import type { TimelineController } from "./controller.ts";
import type { Session } from "../../domain/model.ts";
import { responseRevision } from "./bootstrap-data.ts";

const binding = (session: Session) => JSON.stringify([session.id, session.adapter === "extension" ? null : session.generation]);
const maximumEntry = 16 * 1024 * 1024;
const lifetime = 60 * 60 * 1000;
const capture = (timeline: TimelineController) => {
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
  const fullEvents = [...timeline.fullEvents.values].filter(([, value]) => value.event && !value.loading);
  const weight = estimatedBytes(metadata) + timeline.window.weight + timeline.live.weight + timeline.users.weight + timeline.lifecycle.weight +
    fullEvents.reduce((total, [id]) => total + timeline.fullEvents.weights.get(id)!, 0);
  return { ...metadata, events: timeline.window.entries, live: timeline.live.entries, users: timeline.users.entries,
    lifecycle: timeline.lifecycle.entries, fullEvents, weight };
};
type Snapshot = ReturnType<typeof capture>;

export class SessionCache {
  readonly entries = new BoundedCache<string, Snapshot>(12, { maxWeight: 128 * 1024 * 1024, weigh: snapshot => snapshot.weight });
  clear() { this.entries.clear(); }
  forget(session: Session) { this.entries.delete(binding(session)); }
  remember(timeline: TimelineController) {
    if (!timeline.session || !timeline.booted || !timeline.windowReady || !timeline.historyEpoch) return;
    const snapshot = capture(timeline);
    if (snapshot.weight <= maximumEntry) this.entries.set(binding(timeline.session), snapshot);
  }
  restore(timeline: TimelineController, session: Session) {
    const key = binding(session), saved = this.entries.peek(key);
    this.entries.delete(key);
    if (!saved || Date.now() - saved.at > lifetime) return false;
    timeline.historyEpoch = saved.historyEpoch;
    timeline.sourcePending = saved.sourcePending || session.adapter === "extension" && saved.responseRevision !== responseRevision(session);
    timeline.sourceUnavailable = saved.sourceUnavailable;
    timeline.runningTurnBinding = saved.runningTurnBinding;
    timeline.window.replace(saved.events); timeline.live.replace(saved.live); timeline.users.replace(saved.users);
    timeline.lifecycle.replace(saved.lifecycle);
    for (const [id, value] of saved.fullEvents) timeline.fullEvents.set(id, value);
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
    if (saved.width === timeline.ui.events.clientWidth) timeline.list.heights = new Map(saved.heights);
    timeline.paint(saved.follow, saved.anchor);
    timeline.paintUsers();
    if (!timeline.visible) timeline.savedView = { version: timeline.version, follow: saved.follow, anchor: saved.anchor,
      indexOpen: false };
    return true;
  }
}
