import { isNativeAdapter } from "../../../../src/sessions/session-visibility.ts";
import { activeTurnStart, assistantSpeakerHeader, attachRunProgress, currentTurnToolProgress, presentTimeline, type AgentRecord, type TimelineEntry, type TimelineItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { ReadingAnchor, VirtualList } from "./virtual-list.ts";
import { groupReplyActivity, groupToolActivities } from "../../domain/tool-groups.ts";
import { prepareRowDisclosure } from "../../components/disclosure.ts";

export function toggleToolGroup(list: VirtualList<TimelineItem>, key: string, commit: (anchor?: ReadingAnchor | null) => void) {
  const play = prepareRowDisclosure(list.rows, !list.openItems.has(key));
  commit(toggleAnchor(list, key));
  play?.();
}

function toggleAnchor(list: VirtualList<TimelineItem>, key: string) {
  if (!list.openItems.delete(key)) {
    list.openItems.add(key);
    // A short, bottom-aligned conversation has no reading line to hold. Let its
    // leading space shrink instead of pushing the answer under the composer.
    const index = list.positions.get(key);
    if (index !== undefined && list.items[index].replyGroup && list.totalHeight <= list.viewport.clientHeight) return null;
    return list.layoutAnchor();
  }
  // Keep the reading line unless the removed calls would leave blank space below the tail.
  const anchor = list.layoutAnchor();
  return anchor && { ...anchor, clampToEnd: true };
}

export function animateCompletedActivity(list: VirtualList<TimelineItem>, rows: readonly TimelineItem[]) {
  const last = rows.at(-1), previous = list.items.at(-1);
  if (!last || !previous || !list.rows || list.interacting) return;
  const group = rows.at(-2);
  const reply = group?.replyGroup && !group.event.data.activity && previous.runProgress &&
    last.replyTo && list.positions.has(last.replyTo) && !list.positions.has(group.key);
  const tools = last.toolGroup && !last.toolGroup.running && previous.toolGroupMember &&
    !list.positions.has(last.key) && last.sequences?.includes(previous.sequence);
  // A newly arriving answer owns its entrance. Folding it with the outgoing
  // activity would clip and translate the entire answer, even across screens.
  if (tools || reply && list.positions.has(last.key)) return prepareRowDisclosure(list.rows, false);
}

// Hydration can republish the same projection without changing the directory or launch tools.
const panelRows = new WeakMap<readonly TimelineItem[], {
  directory: TimelineController["agents"];
  version: number;
  count: number;
  binding: string;
  agents: AgentRecord[];
  launchTools: Map<string, TimelineItem>;
}>();

function snapshotRows(t: TimelineController, projected: readonly TimelineItem[], scope: string) {
  const directory = t.agents;
  const binding = JSON.stringify([scope, t.session?.generation, t.historyEpoch, t.liveCursor]);
  const previous = panelRows.get(projected);
  if (previous?.directory === directory && previous.version === directory.version &&
      previous.count === directory.records.size && previous.binding === binding) return previous;

  // Directory records (including their field clocks) mutate in place, even inside launch tools.
  const copies = new Map<AgentRecord, AgentRecord>();
  function copy(record: AgentRecord) {
    let snapshot = copies.get(record);
    if (!snapshot) {
      snapshot = { ...record, fields: { ...record.fields } };
      copies.set(record, snapshot);
    }
    return snapshot;
  }
  const agents: AgentRecord[] = [];
  for (const record of directory.records.values()) {
    if (record.scope === scope) agents.push(copy(record));
  }
  agents.sort((left, right) => (left.startSequence ?? left.stateSequence) - (right.startSequence ?? right.stateSequence) || left.key.localeCompare(right.key));
  const launchTools = new Map<string, TimelineItem>();
  if (directory.launchIds.size) {
    const launches = new Map<TimelineItem, TimelineItem>();
    for (const { agentTask, launchTool } of projected) {
      if (agentTask?.scope !== scope || !launchTool) continue;
      let launch = launches.get(launchTool);
      if (!launch) {
        launch = { ...launchTool, ownerAgent: launchTool.ownerAgent && copy(launchTool.ownerAgent),
          spawnedAgents: launchTool.spawnedAgents?.map(copy) };
        launches.set(launchTool, launch);
      }
      launchTools.set(agentTask.key, launch);
    }
  }
  const rows = { directory, version: directory.version, count: directory.records.size, binding, agents, launchTools };
  panelRows.set(projected, rows);
  return rows;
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
  const merge = isNativeAdapter(t.session.adapter);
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
    t.session.activity,
    t.agents.version,
    t.agents.records.size,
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
  const { agents, launchTools } = snapshotRows(t, projected ?? [], scope);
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
    entries,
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

function panelProjectionEntries(t: TimelineController, entries: readonly TimelineEntry[]) {
  // A tool may precede its lifecycle row, or the directory may know it from a different window.
  const launches = new Set<string>();
  for (const { event } of entries) {
    if (event.type.startsWith("subagent.") && event.data.toolCallId) launches.add(event.data.toolCallId);
  }
  // Keep every child activity and every possible owner of a launch, including ambiguous calls.
  return entries.filter(({ event: { data, type } }) => data.agentId || type.startsWith("subagent.") ||
    data.toolCallId && (launches.has(data.toolCallId) || t.agents.launchIds.has(data.toolCallId)));
}

export function paint(this: TimelineController, follow: boolean, anchor?: ReadingAnchor | null) {
  this.projectionDirty = true;
  if (!this.visible && (!this.panelActive || !this.session)) return;
  if (this.visible && this.publication.defer(follow, anchor)) return;
  const entries = timelineEntries(this);
  const projectionEntries = this.visible ? entries : panelProjectionEntries(this, entries);
  const raw = this.publication.project(projectionEntries, {
    mergeConnectionGenerations: isNativeAdapter(this.session?.adapter),
    sessionIdle: this.session?.activity === "idle",
    agents: this.agents,
  }, !this.visible);
  this.publishAgents(entries, raw);
  if (!this.visible) {
    this.refreshToolDialog();
    return;
  }
  const projected = raw.map(item => this.decorate(item));
  // Uncommitted stream text has no journal cursor, history link or cached row.
  const preview = this.preview;
  if (preview && this.mainTail && !this.sourceUnavailable && !this.sourcePending && this.session?.connected &&
      preview.generation === this.session.generation && (preview.text || preview.tool)) {
    const content = [preview.offset ? `…${preview.text}` : preview.text, preview.tool].filter(Boolean).join("\n\n");
    projected.push({ key: `preview:${preview.id}`, revision: String(preview.revision), sequence: 0, messageText: content,
      event: { id: preview.id, sessionId: this.session.id, generation: preview.generation, timestamp: preview.timestamp,
        type: "assistant.message", data: { content, model: this.session.model } } });
  }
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
  const preceding = this.hasEarlier && published.length && !published[0].isUserMessage
    ? this.users.entries.findLast(user => user.sequence < published[0].sequence) : undefined;
  const grouped = groupReplyActivity(published, this.list.openItems, anchor?.alignStart ? anchor.key : undefined, preceding);
  const items = presentTimeline(grouped, this.session);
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
      isNativeAdapter(session.adapter) && this.historyEpoch && last.event.generation === `native:${this.historyEpoch}`);
    if (fresh && this.mainTail && local?.localCommandId && this.outbox.awaitingReply(local.localCommandId, session)) {
      awaitingLocal = local;
    } else if (!local && latestWindow && bound) {
      const running = !rawTail?.replyTo && !grouped.at(-2)?.replyGroup && this.render.isRunning?.();
      const turn = running || (fresh && rawTail?.isUserMessage) ? activeTurnStart(turnEntries) : undefined;
      // During catch-up only the exact previously published turn can keep its progress.
      runBinding = running && turn ? JSON.stringify([session.id, session.generation, this.historyEpoch, turn.startedAt,
        session.usage?.turn?.startedAt, session.lastResponse?.id, session.lastResponse?.completed]) : null;
      if (running && turn && (fresh || this.runningTurnBinding === runBinding)) {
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
  this.messageArrival.prepare(items, this.windowReady || !this.session,
    (follow || !this.list.items.length) && !this.loading && !this.cached && !this.restoringView && !this.sourcePending && !this.sourceUnavailable,
    replacements, this.list.items.findLast(item => !item.speakerHeader));
  const data = this.ui.events.dataset;
  const users = String(items.reduce((count, item) => count + (item.isUserMessage ? 1 : 0), 0));
  // Keep this diagnostic in native events, independent of the number of wire rows.
  const covered = this.window.entries.reduce((count, { event }) =>
    count + (event.type === "assistant.activity" ? event.data.activity?.count ?? 1 : 1), 0);
  if (data.bufferedEvents !== String(covered)) data.bufferedEvents = String(covered);
  if (data.oldestSequence !== String(this.window.oldest ?? 0)) data.oldestSequence = String(this.window.oldest ?? 0);
  if (data.bufferedUsers !== users) data.bufferedUsers = users;
  if (data.bufferBytes !== String(this.window.weight)) data.bufferBytes = String(this.window.weight);
  if (data.cachedPages !== String(this.historyPages.values.size)) data.cachedPages = String(this.historyPages.values.size);
  const empty = this.sourceUnavailable ? (session?.adapter === "extension" ? "Copilot history unavailable." : "Native history unavailable.")
    : this.loading && !items.length ? "Loading conversation…" : this.session?.connected ? "" : "No conversation events recorded.";
  if (this.ui["history-empty"].textContent !== empty) this.ui["history-empty"].textContent = empty;
  this.projectionDirty = false;
  const rows = groupToolActivities(items, this.list.openItems, liveTail ? undefined : this.list.items);
  const fold = liveTail && !this.loading && !this.cached && !this.restoringView && !anchor
    ? animateCompletedActivity(this.list, rows) : undefined;
  this.list.setItems(rows, { follow, anchor });
  fold?.();
  if (this.detailBase) {
    const current: TimelineItem | undefined = published.find(item => item.key === this.detailBase?.key);
    if (current) this.detailBase = current;
    this.refreshToolDialog();
  }
  this.messageRecovery.refresh();
}
