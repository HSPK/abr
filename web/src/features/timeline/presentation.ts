import { activeTurnStartedAt, assistantSpeakerHeader, collapseHiddenTools, currentTurnToolProgress, projectTimeline, presentTimeline, type TimelineEntry, type TimelineItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { ReadingAnchor } from "./virtual-list.ts";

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
  const liveTail = !this.sourcePending && !this.sourceUnavailable && this.window.newest !== null &&
    (this.live.newest === null || this.window.newest >= this.live.newest);
  const rawTail = published.at(-1);
  const visibleItems = this.hideToolCalls ? collapseHiddenTools(published) : published;
  const items = presentTimeline(visibleItems, this.session);
  // A raw read or a gated projection is not yet a replacement for the local message.
  const keys = new Map<string, TimelineItem>();
  const replacements = this.outbox.reconcile(items, (key, item) => keys.set(key, item));
  if (keys.size) this.list.reconcileKeys(keys);
  const confirmedTail = liveTail && !this.outbox.awaitingNative(this.session);
  const showRunning = Boolean(this.render.isRunning?.()) && confirmedTail && Boolean(rawTail);
  const tail = items.at(-1) ?? rawTail;
  // The progress row replaces the active tool group, not its speaker header.
  if (showRunning && this.hideToolCalls && tail?.toolGroup) items.pop();
  if (confirmedTail && this.mainTail && !this.cached && !this.moreSync && this.session?.connected &&
      rawTail?.isUserMessage && rawTail.event.generation === this.session.generation &&
      activeTurnStartedAt(entries) === rawTail.event.timestamp) {
    items.push(assistantSpeakerHeader(rawTail, this.session));
  }
  this.render.setRunningEntry(showRunning && tail ? tail.key : null);
  if (showRunning && tail) {
    const startedAt = activeTurnStartedAt(entries) ?? this.session?.usage?.turn?.startedAt ?? tail.event.timestamp;
    const fallbackProgress = currentTurnToolProgress(entries);
    const fallbackRev = fallbackProgress
      ? `${fallbackProgress.toolCount}:${fallbackProgress.activeToolCount}:${fallbackProgress.currentToolIndex ?? ""}:${fallbackProgress.currentToolName ?? ""}:${fallbackProgress.inputTokens ?? 0}:${fallbackProgress.outputTokens ?? 0}`
      : "";
    items.push({
      key: "running:turn",
      revision: `running:${startedAt}:${fallbackRev}`,
      sequence: tail.sequence,
      event: tail.event,
      runningRow: { startedAt, showTurnProgress: true, ...(fallbackProgress ? { fallbackProgress } : {}) },
    });
  }
  items.push(...this.outbox.project(this.session, outgoingWindow));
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
  this.list.setItems(items, { follow, anchor });
  if (this.detailBase) {
    const current: TimelineItem | undefined = items.find(item => item.key === this.detailBase?.key);
    if (current) this.detailBase = current;
    this.refreshToolDialog();
  }
  this.messageRecovery.refresh();
}
