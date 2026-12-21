import { activeTurnStart, assistantSpeakerHeader, attachRunProgress, currentTurnToolProgress, projectTimeline, presentTimeline, type TimelineEntry, type TimelineItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { ReadingAnchor, VirtualList } from "./virtual-list.ts";
import { groupToolActivities } from "../../domain/tool-groups.ts";

export function toggleToolGroup(list: VirtualList<TimelineItem>, key: string) {
  if (!list.openItems.delete(key)) {
    list.openItems.add(key);
    return;
  }
  // Keep the reading line unless the removed calls would leave blank space below the tail.
  const anchor = list.layoutAnchor();
  return anchor && { ...anchor, clampToEnd: true };
}

export function publishAgentsSnapshot(
  t: TimelineController,
  entries?: readonly TimelineEntry[],
  projected?: readonly TimelineItem[],
) {
  if (!t.onAgentsChange) return;
  if (!t.session || !entries) {
    if (!t.agentsSignature) return;
    t.agentsSignature = "";
    t.onAgentsChange({
      sessionId: "",
      generation: "",
      historyEpoch: null,
      liveCursor: 0,
      session: null,
      mergeConnectionGenerations: false,
      sessionIdle: false,
      agents: [],
      launchTools: new Map(),
      entries: [],
      revision: ++t.agentsRevision,
    });
    return;
  }
  const merge = t.session.adapter === "extension";
  const sessionIdle = t.session.activity === "idle";
  const updatesKey = t.toolUpdates.size
    ? [...t.toolUpdates.values()].map(entry => `${entry.sequence}:${entry.event.id}`).join(",")
    : "";
  const signature = JSON.stringify([
    t.session.id,
    t.session.generation,
    t.historyEpoch ?? "",
    t.session.model ?? "",
    t.session.modelName ?? "",
    t.session.models?.length ?? 0,
    merge,
    sessionIdle,
    t.agents.version,
    t.window.version,
    t.fullEventsVersion,
    updatesKey,
    entries.length,
    entries[0]?.sequence ?? null,
    entries.at(-1)?.sequence ?? null,
  ]);
  if (signature === t.agentsSignature) return;
  t.agentsSignature = signature;
  const scope = JSON.stringify([t.session.id, merge ? null : t.session.generation]);
  const agents = [...t.agents.records.values()]
    .filter(record => record.scope === scope)
    .sort((left, right) => (left.startSequence ?? left.stateSequence) - (right.startSequence ?? right.stateSequence) || left.key.localeCompare(right.key))
    .map(record => ({ ...record }));
  const launchTools = new Map<string, TimelineItem>();
  if (projected) {
    for (const item of projected) {
      if (item.agentTask && item.launchTool) launchTools.set(item.agentTask.key, item.launchTool);
    }
  }
  t.onAgentsChange({
    sessionId: t.session.id,
    generation: t.session.generation,
    historyEpoch: t.historyEpoch,
    liveCursor: t.liveCursor,
    session: { ...t.session },
    mergeConnectionGenerations: merge,
    sessionIdle,
    agents,
    launchTools,
    entries: [...entries],
    revision: ++t.agentsRevision,
  });
}

function timelineEntries(t: TimelineController): readonly TimelineEntry[] {
  if (t.toolUpdates.size) {
    const calls = new Set<string>();
    for (const item of t.window.entries) if (item.event.data.toolCallId) calls.add(t.callKey(item.event));
    for (const key of t.toolUpdates.keys()) if (!calls.has(key)) t.toolUpdates.delete(key);
  }
  return t.toolUpdates.size
    ? [...t.window.entries, ...t.toolUpdates.values()].sort((a, b) => a.sequence - b.sequence)
    : t.window.entries;
}

export function paint(this: TimelineController, follow: boolean, anchor?: ReadingAnchor | null) {
  this.projectionDirty = true;
  if (!this.visible) {
    if (this.panelActive && this.session) {
      const entries = timelineEntries(this);
      const projected = projectTimeline(entries, {
        mergeConnectionGenerations: this.session.adapter === "extension",
        sessionIdle: this.session.activity === "idle",
        agents: this.agents,
      }).map(item => this.decorate(item));
      this.publishAgents(entries, projected);
      this.refreshToolDialog();
    }
    return;
  }
  if (this.publication.defer(follow, anchor)) return;
  const entries = timelineEntries(this);
  const projected = projectTimeline(entries, { mergeConnectionGenerations: this.session?.adapter === "extension",
    sessionIdle: this.session?.activity === "idle", agents: this.agents }).map(item => this.decorate(item));
  this.publishAgents(entries, projected);
  const outgoingWindow = this.mainTail ? undefined : { epoch: this.historyEpoch, newest: this.window.newest };

  let publishCount = projected.length;
  if (this.outbox.awaitingNative(this.session, outgoingWindow)) {
    for (const [index, item] of projected.entries()) {
      if (this.outbox.needsIdentity(item, this.historyEpoch, this.session)) {
        const cached = this.fullEvents.peek(item.event.id);
        if (cached?.event || cached?.error || !this.outbox.canReadIdentity(item, this.historyEpoch, this.session)) {
          this.outbox.unavailableIdentity(item, this.historyEpoch, this.session);
        } else {
          publishCount = Math.min(publishCount, index);
          if (!cached && this.pendingDetails.size < 4) this.messageRecovery.load(item);
        }
      }
    }
    const awaiting = projected.findIndex(item => this.outbox.awaitsReceipt(item, this.historyEpoch, this.session));
    if (awaiting >= 0) publishCount = Math.min(publishCount, awaiting);
  }

  const startupOnly = !this.hasEarlier && this.mainTail && projected.every(item =>
    ["session.start", "session.model_change", "session.title_changed"].includes(item.event.type));
  const published = startupOnly ? [] : publishCount < projected.length ? projected.slice(0, publishCount) : projected;
  const latestWindow = this.window.newest !== null &&
    (this.live.newest === null || this.window.newest >= this.live.newest);
  const liveTail = latestWindow && !this.sourcePending && !this.sourceUnavailable;
  const rawTail = published.at(-1);
  const items = presentTimeline(published, this.session);
  // A raw read or a gated projection is not yet a replacement for the local message.
  const keys = new Map<string, TimelineItem>();
  const replacements = this.outbox.reconcile(items, (key, item) => keys.set(key, item));
  if (keys.size) this.list.reconcileKeys(keys);
  const outgoing = this.outbox.project(this.session, outgoingWindow);
  const session = this.session;
  let runningKey: string | null = null;
  let runBinding: string | null = null;
  let awaitingLocal: TimelineItem | undefined;
  // Expanding a disclosure or scrolling disables auto-follow, not the live turn in an
  // otherwise contiguous window. Never project live state onto a historical jump.
  const atTail = this.mainTail || this.windowReady && !this.loading && !this.historyNavigation &&
    this.historyAfter?.newest === this.window.newest && this.historyAfter.cursor >= this.liveCursor && latestWindow;
  const fresh = session?.connected && !this.cached && !this.moreEvents && !this.sourcePending && !this.sourceUnavailable;
  if (session && atTail && !this.sourceMissing && (fresh || this.runningTurnBinding)) {
    const local = outgoing.findLast(item => !item.preservesTurn);
    // A native user row held for receipt reconciliation hasn't taken over the visible turn yet.
    const gated = projected[publishCount];
    const turnEntries = gated ? entries.filter(entry => entry.sequence < gated.sequence) : entries;
    const last = turnEntries.at(-1);
    // Native history identifies the journal by epoch, not by the extension's connection generation.
    const bound = last && (last.event.generation === session.generation ||
      session.adapter === "extension" && this.historyEpoch && last.event.generation === `native:${this.historyEpoch}`);
    if (fresh && this.mainTail && local?.localCommandId && this.outbox.awaitingReply(local.localCommandId, session)) {
      awaitingLocal = local;
    } else if (!local && latestWindow && bound) {
      const turn = activeTurnStart(turnEntries);
      // During catch-up only the exact previously published turn can keep its progress.
      runBinding = turn ? JSON.stringify([session.id, session.generation, this.historyEpoch, turn.startedAt,
        session.usage?.turn?.startedAt, session.lastResponse?.id, session.lastResponse?.completed]) : null;
      if (this.render.isRunning?.() && turn && (fresh || this.runningTurnBinding === runBinding)) {
        const start = turn.startedAt;
        const idle = turnEntries.findLast(entry => entry.event.type === "session.idle" && !entry.event.data.agentId && !entry.event.data.parentToolCallId);
        runningKey = attachRunProgress(items, { ...turn, progress: currentTurnToolProgress(turnEntries) }, () =>
          assistantSpeakerHeader({ ...last, key: `turn:${start}`, revision: start,
            event: { ...last.event, timestamp: start, data: {} }, speakerModel: session.model }, session), undefined, idle?.sequence);
      } else if (fresh && rawTail?.isUserMessage && turn?.startedAt === rawTail.event.timestamp) {
        items.push({ ...assistantSpeakerHeader(rawTail, session), waitingForReply: true });
      }
    }
  }
  for (const local of outgoing) {
    items.push(local);
    if (local === awaitingLocal) items.push({ ...assistantSpeakerHeader(local, session), waitingForReply: true });
  }
  this.runningTurnBinding = runningKey ? runBinding : null;
  this.render.setRunningEntry(runningKey);
  this.messageArrival.prepare(items, this.windowReady,
    follow && !this.loading && !this.cached && !this.restoringView && !this.sourcePending && !this.sourceUnavailable, replacements);
  this.ui.events.dataset.bufferedEvents = String(this.window.entries.length);
  this.ui.events.dataset.oldestSequence = String(this.window.oldest ?? 0);
  this.ui.events.dataset.bufferedUsers = String(items.reduce((count, item) => count + (item.isUserMessage ? 1 : 0), 0));
  this.ui.events.dataset.bufferBytes = String(this.window.weight);
  this.ui.events.dataset.cachedPages = String(this.historyPages.values.size);
  this.ui["history-empty"].textContent = this.sourceUnavailable ? "Copilot history unavailable."
    : this.loading && !items.length ? "Loading conversation…" : this.session?.connected ? "" : "No conversation events recorded.";
  this.projectionDirty = false;
  this.list.setItems(groupToolActivities(items, this.list.openItems, liveTail ? undefined : this.list.items), { follow, anchor });
  if (this.detailBase) {
    const current: TimelineItem | undefined = items.find(item => item.key === this.detailBase?.key);
    if (current) this.detailBase = current;
    this.refreshToolDialog();
  }
  this.messageRecovery.refresh();
}
