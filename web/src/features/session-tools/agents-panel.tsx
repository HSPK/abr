import { For, Show, batch, createEffect, createMemo, createRenderEffect, createSignal, mapArray, onCleanup, onMount } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { placeRows } from "../../shared/ordered-rows.ts";
import { textHint } from "../../shared/text-hint.ts";
import { Popover } from "@kobalte/core/popover";
import type { InspectionSnapshot } from "../../../../src/protocol/session-inspection-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view, isConversationPage } from "../../app/state.ts";
import { Button, EmptyState, Icon, PopoverTrigger } from "../../components/index.ts";
import {
  AgentDirectory,
  cleanText as safe,
  assistantSpeakerHeader,
  attachRunProgress,
  presentTimeline,
  projectSubagentTimeline,
  resolveModelDisplayName,
  resolveModelProvider,
  subagentTurnProgress,
  type AgentRecord,
  type ModelProvider,
  type TimelineItem,
} from "../../domain/model.ts";
import { useSecondClock } from "../../shared/clock.ts";
import { formatElapsedHMS, formatTimestamp } from "../../shared/format.ts";
import { ModelBrandIcon } from "../timeline/model-brand.tsx";
import { sessionToolsView } from "./controller.ts";
import { shortId } from "../../shared/short-id.ts";
import { SubagentConversation } from "./subagent-conversation.tsx";
import { openSubagentTool, subagentConversationHost, subagentSnapshot } from "./subagent-store.ts";

type TaskInspectionRow = Extract<InspectionSnapshot, { kind: "tasks" }>["rows"][number];
type ProgressState = "running" | "completed" | "failed" | "pending";

interface MergedAgent {
  selectionKey: string;
  id?: string;
  label: string;
  status: string;
  progressState: ProgressState;
  model?: string;
  modelName?: string;
  provider: ModelProvider;
  progressText: string;
  startedAt?: string;
  startMs?: number;
  endedAt?: string;
  durationMs?: number;
  description?: string;
  agentType?: string;
  executionMode?: string;
  contextTier?: string;
  reasoningEffort?: string;
  parentId?: string;
  toolCallId?: string;
  error?: string;
  launchTool?: TimelineItem;
  timelineRecord?: AgentRecord;
}

function normalizeStatus(raw?: string): string {
  const value = raw?.trim();
  if (!value) return "Unknown";
  const key = value.toLowerCase().replaceAll(/[\s-]+/g, "_");
  if (["running", "in_progress", "working", "starting", "loading", "active"].includes(key)) return "Working";
  if (["completed", "complete", "done", "succeeded", "success"].includes(key)) return "Completed";
  if (["failed", "error"].includes(key)) return "Failed";
  if (["cancelled", "canceled", "aborted"].includes(key)) return "Cancelled";
  if (["pending", "queued", "waiting"].includes(key)) return "Pending";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function toProgressState(status: string): ProgressState {
  const value = status.toLowerCase().replaceAll(/[\s-]+/g, "_");
  if (["working", "running", "in_progress", "starting", "loading", "active"].includes(value)) return "running";
  if (["completed", "complete", "done", "succeeded", "success"].includes(value)) return "completed";
  if (["failed", "error", "blocked"].includes(value)) return "failed";
  return "pending";
}

function parseMs(value?: string): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function settledDurationMs(durationMs?: number, start?: number, endedAt?: string): number | undefined {
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) return durationMs;
  const end = parseMs(endedAt);
  if (start !== undefined && end !== undefined && end >= start) return end - start;
  return undefined;
}

function buildMergedAgent(
  row: TaskInspectionRow | undefined,
  record: AgentRecord | undefined,
  models: typeof sessionToolsView.models,
): MergedAgent {
  const selectionKey = record?.key || `task:${row!.id}`;
  const id = record?.id ?? row?.id;
  const label = safe(record?.displayName || record?.name || row?.displayName || record?.label || row?.agentType || "Subagent");
  const status = record?.state && record.state !== "Unknown"
    ? normalizeStatus(record.state)
    : normalizeStatus(row?.status);
  const progressState = toProgressState(status);
  const model = row?.resolvedModel || record?.model || row?.model;
  const modelName = resolveModelDisplayName(model, undefined, models);
  const provider = resolveModelProvider(model, modelName);
  const startedAt = record?.startedAt || row?.startedAt;
  const startMs = parseMs(startedAt);
  const endedAt = record?.endedAt || row?.completedAt;
  const durationMs = settledDurationMs(record?.durationMs, startMs, endedAt);
  const description = record?.description || row?.description;
  const error = record?.error;
  const progressText = safe(progressState === "running"
    ? record?.currentActivity || description || "Working\u2026"
    : error || description || "");

  return {
    selectionKey,
    id,
    label,
    status,
    progressState,
    model,
    modelName,
    provider,
    progressText,
    startedAt,
    startMs,
    endedAt,
    durationMs,
    description,
    agentType: record?.agentType || row?.agentType,
    executionMode: record?.executionMode || row?.executionMode,
    contextTier: record?.contextTier,
    reasoningEffort: record?.reasoningEffort,
    parentId: record?.parentId,
    toolCallId: record?.toolCallId,
    error,
    timelineRecord: record,
  };
}

function sameRecord(previous?: AgentRecord, record?: AgentRecord) {
  // Snapshots copy records. The directory signature includes the derived label, not its source.
  if (!record || !previous) return previous === record;
  return record.key === previous.key && record.signature !== undefined && record.signature === previous.signature &&
    record.id === previous.id && record.displayName === previous.displayName && record.name === previous.name;
}

function compareAgents(left: MergedAgent, right: MergedAgent) {
  const runningDiff = Number(right.progressState === "running") - Number(left.progressState === "running");
  if (runningDiff !== 0) return runningDiff;
  if (left.startMs !== right.startMs) {
    if (left.startMs === undefined) return 1;
    if (right.startMs === undefined) return -1;
    return right.startMs - left.startMs;
  }
  return left.selectionKey.localeCompare(right.selectionKey);
}

function listRow(agent: MergedAgent) {
  const { selectionKey, id, toolCallId, label, progressState, status, startMs, durationMs, progressText } = agent;
  return { selectionKey, id, toolCallId, label, progressState, status, startMs, durationMs, progressText,
    meta: agent.modelName || agent.agentType || "" };
}

function AgentActivity(props: { text: string }) {
  // Keep the text node through empty states when an agent finishes or resumes.
  const text = document.createTextNode("");
  createRenderEffect(() => { text.data = props.text; });
  return <span class="agent-list-activity" ref={textHint}>{text}</span>;
}

function agentElapsed(agent: Pick<MergedAgent, "progressState" | "startMs" | "durationMs">, now: () => number): string {
  if (agent.progressState === "running") {
    const start = agent.startMs;
    return start !== undefined ? formatElapsedHMS(Math.max(0, now() - start)) : "";
  }
  return formatElapsedHMS(agent.durationMs);
}

function metadataEntries(agent: MergedAgent): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const push = (label: string, value?: string) => {
    const cleaned = value ? safe(value).trim() : "";
    if (cleaned) rows.push({ label, value: cleaned });
  };
  push("ID", agent.id);
  push("Parent ID", agent.parentId);
  push("Tool call", agent.toolCallId);
  if (agent.model && agent.model !== agent.modelName) push("Model ID", agent.model);
  push("Mode", agent.executionMode);
  push("Context tier", agent.contextTier);
  push("Reasoning", agent.reasoningEffort);
  push("Started", formatTimestamp(agent.startedAt));
  push("Finished", formatTimestamp(agent.endedAt));
  return rows;
}

export function AgentsPanel(props: { query: string; actions: () => ApplicationActions }) {
  const currentSessionId = () => sessionToolsView.binding.split("\0")[0] ?? "";

  const activeSnapshot = createMemo(() => {
    const snapshot = subagentSnapshot();
    const sessionId = currentSessionId();
    return snapshot && (!sessionId || snapshot.sessionId === sessionId) ? snapshot : null;
  });

  // Inspection reconciles store rows in place. Snapshot each row only when its own fields change.
  const taskSnapshots = mapArray(() => {
    const data = sessionToolsView.slots.tasks.data;
    return data?.kind === "tasks" ? data.rows.filter(row => row.type === "agent") : [];
  }, row => createMemo(() => ({ ...row })));
  const agentTasks = createMemo(() => {
    const taskRows = taskSnapshots().map(read => read());
    const tasksById = new Map<string, TaskInspectionRow>();
    for (const row of taskRows) tasksById.set(row.id, row);
    return { taskRows, tasksById };
  });

  const context = createMemo(() => ({
    binding: sessionToolsView.binding,
    models: sessionToolsView.models.map(({ id, name }) => ({ id, name })),
  }));
  // Keep one snapshot in source order and reuse its display order for activity-only updates.
  const sources: { row?: TaskInspectionRow; context: ReturnType<typeof context>; agent: MergedAgent }[] = [];
  let order: number[] = [];
  const mergedAgents = createMemo<MergedAgent[]>(previous => {
    const { taskRows, tasksById } = agentTasks();
    const timelineAgents = activeSnapshot()?.agents ?? [];
    const current = context();
    const consumedTaskIds = new Set<string>();
    let count = 0, changed = false, resort = false;
    function add(row?: TaskInspectionRow, record?: AgentRecord) {
      const index = count++;
      const cached = sources[index];
      if (cached && cached.context === current && cached.row === row && sameRecord(cached.agent.timelineRecord, record)) return;
      const agent = buildMergedAgent(row, record, current.models);
      sources[index] = { row, context: current, agent };
      changed = true;
      if (!cached || cached.agent.selectionKey !== agent.selectionKey || cached.agent.startMs !== agent.startMs ||
          (cached.agent.progressState === "running") !== (agent.progressState === "running")) resort = true;
    }

    for (const record of timelineAgents) {
      const matchedRow = record.id ? tasksById.get(record.id) : undefined;
      if (matchedRow) consumedTaskIds.add(matchedRow.id);
      add(matchedRow, record);
    }

    for (const row of taskRows) {
      if (consumedTaskIds.has(row.id)) continue;
      add(row);
    }

    sources.length = count;
    if (resort || count !== order.length) {
      order = sources.map((_, i) => i).sort((a, b) => compareAgents(sources[a].agent, sources[b].agent));
    } else if (!changed) return previous;
    return order.map(i => sources[i].agent);
  }, []);

  const selectedAgent = createMemo<MergedAgent | null>(() => {
    const target = sessionToolsView.selectedAgent;
    if (!target) return null;
    if (target.token) {
      const matches = mergedAgents().filter(agent => [agent.id, agent.toolCallId, agent.selectionKey]
        .some(key => key && shortId(key, 4) === target.token));
      return matches.length === 1 ? matches[0] : null;
    }
    const matched = mergedAgents().find(agent =>
      (target.key && agent.selectionKey === target.key) ||
      (target.id && agent.id === target.id) ||
      (target.toolCallId && agent.toolCallId === target.toolCallId),
    );
    if (matched) return matched;
    return {
      selectionKey: target.key || (target.id ? `task:${target.id}` : target.toolCallId ? `launch:${target.toolCallId}` : "selected"),
      id: target.id,
      label: safe(target.label || (target.id ? `Subagent ${target.id.slice(0, 8)}` : "Subagent")),
      status: "Unknown",
      progressState: "pending",
      provider: "copilot",
      progressText: "",
      toolCallId: target.toolCallId,
    };
  });

  // A launch can appear or disappear independently of the agent's lifecycle.
  const selectedLaunch = createMemo(() => {
    const record = selectedAgent()?.timelineRecord;
    return record && activeSnapshot()?.launchTools.get(record.key);
  });
  const activeAgent = createMemo(() => {
    const agent = selectedAgent(), launchTool = selectedLaunch();
    return agent && launchTool ? { ...agent, launchTool } : agent;
  });

  const filteredAgents = createMemo(() => {
    if (activeAgent()) return [];
    const search = props.query.trim().toLowerCase();
    if (!search) return mergedAgents();
    return mergedAgents().filter(agent =>
      [agent.label, agent.status, agent.modelName, agent.model, agent.progressText, agent.description, agent.id]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(search),
    );
  });

  // Keep the reactive list flat: launch tools and history belong only to the detail view.
  const [rows, setRows] = createStore<ReturnType<typeof listRow>[]>([]);
  createRenderEffect<MergedAgent[]>(previous => {
    const next = filteredAgents();
    if (next.length !== previous.length || next.some((agent, i) => agent.selectionKey !== previous[i].selectionKey)) {
      setRows(reconcile(next.map(listRow), { key: "selectionKey" }));
    } else {
      batch(() => {
        next.forEach((agent, i) => {
          if (agent !== previous[i]) setRows(i, listRow(agent));
        });
      });
    }
    return next;
  }, []);
  const visibility = new WeakMap<Element, (visible: boolean) => void>();
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) visibility.get(entry.target)?.(entry.isIntersecting);
  });
  onCleanup(() => observer.disconnect());

  const panelVisible = () => isConversationPage(view.page) && view.sessionPanel === "agents";
  const [docHidden, setDocHidden] = createSignal(document.hidden);

  onMount(() => {
    const onVisibility = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() => {
      document.removeEventListener("visibilitychange", onVisibility);
      props.actions().sessionTools.setActiveSubagent(null, false);
    });
  });

  createEffect(() => {
    const visible = panelVisible() && !docHidden();
    const current = activeAgent();
    props.actions().sessionTools.setActiveSubagent(
      current ? { key: current.selectionKey, id: current.id, toolCallId: current.toolCallId } : null,
      visible && Boolean(current),
    );
  });

  const activeHistory = createMemo(() => {
    const current = activeAgent();
    const state = props.actions().sessionTools.subagentHistory.state();
    return current && state.targetKey === current.selectionKey ? state : null;
  });

  const hasVisibleRunning = () => {
    if (!panelVisible()) return false;
    const current = activeAgent();
    if (current) return current.progressState === "running" && current.startMs !== undefined;
    return filteredAgents().some(agent => agent.progressState === "running" && agent.startMs !== undefined);
  };

  const now = useSecondClock(hasVisibleRunning);

  const activeEntries = createMemo(() => activeHistory()?.entries);
  const historyReady = createMemo(() => Boolean(activeHistory()?.loaded && !activeHistory()?.loading));
  const conversationAgent = createMemo(activeAgent, undefined, {
    equals: (a, b) => a === b || Boolean(a && b && a.selectionKey === b.selectionKey && a.id === b.id &&
      a.toolCallId === b.toolCallId && a.model === b.model && a.modelName === b.modelName &&
      a.progressState === b.progressState && a.startedAt === b.startedAt &&
      a.launchTool?.sequence === b.launchTool?.sequence && a.timelineRecord?.key === b.timelineRecord?.key &&
      a.timelineRecord?.signature === b.timelineRecord?.signature),
  });
  const mergeGenerations = createMemo(() => activeSnapshot()?.mergeConnectionGenerations);
  const sessionIdle = createMemo(() => activeSnapshot()?.sessionIdle);
  // Status and title changes affect presentation, not which history events belong to the agent.
  const projectionTarget = createMemo(() => {
    const current = conversationAgent();
    return current && {
      id: current.id, toolCallId: current.toolCallId, model: current.model, recordKey: current.timelineRecord?.key,
    };
  }, null, {
    equals: (a, b) => a === b || Boolean(a && b && a.id === b.id && a.toolCallId === b.toolCallId &&
      a.model === b.model && a.recordKey === b.recordKey),
  });
  const directoryEntries = createMemo(() => {
    const subagentEntries = activeEntries();
    if (!subagentEntries?.length) return [];
    const current = projectionTarget();
    const entries = activeSnapshot()?.entries ?? [];
    const ids = new Set([current?.id]);
    const calls = new Set([current?.toolCallId]);
    for (const { event: { data } } of subagentEntries) {
      if (data.agentId) ids.add(data.agentId);
      if (data.toolCallId) calls.add(data.toolCallId);
    }
    // Include agents launched by loaded tools even when their lifecycle is only in the main window.
    for (const { event: { type, data } } of entries) {
      if (type.startsWith("subagent.") && data.toolCallId && calls.has(data.toolCallId) && data.agentId) ids.add(data.agentId);
    }
    return entries.filter(({ event: { data } }) =>
      (data.agentId && ids.has(data.agentId)) || (data.toolCallId && calls.has(data.toolCallId)));
  }, [], { equals: (a, b) => a.length === b.length && a.every((entry, i) => entry === b[i]) });

  const projection = createMemo<TimelineItem[]>(() => {
    const current = projectionTarget();
    const subagentEntries = activeEntries();
    const merge = mergeGenerations();
    if (!current || !subagentEntries?.length || merge === undefined) return [];
    const entries = directoryEntries();
    const agents = new AgentDirectory(Math.max(64, entries.length + subagentEntries.length + 16));
    agents.observe(entries, merge);
    agents.observe(subagentEntries, merge);
    if (current.model) {
      const record = current.recordKey
        ? agents.records.get(current.recordKey)
        : [...agents.records.values()].find(candidate =>
            (current.id && candidate.id === current.id) || (current.toolCallId && candidate.toolCallId === current.toolCallId));
      if (record && !record.model) record.model = current.model;
    }
    return projectSubagentTimeline(subagentEntries, current, { mergeConnectionGenerations: merge, sessionIdle: sessionIdle(), agents });
  });

  // Other agents' snapshots can refresh hydration without changing this turn's usage.
  const turnProgress = createMemo(() => {
    const current = conversationAgent();
    return current?.progressState === "running" ? subagentTurnProgress(activeEntries() ?? [], current) : undefined;
  });

  const conversation = createMemo(() => {
    const current = conversationAgent();
    const snapshot = activeSnapshot();
    if (!current || !snapshot) return null;
    const source = projection();
    const host = subagentConversationHost();
    // Hydration can change on a snapshot even when the selected history has not changed.
    const projected = host ? source.map(item => host.decorate(item)) : source;
    const isRunning = current.progressState === "running";
    const items = presentTimeline(projected, snapshot.session, { preferModelSpeaker: true });
    if (isRunning && (items.length > 0 || projected.length > 0 || historyReady())) {
      const tail = items.at(-1) ?? projected.at(-1);
      const startedAt = current.startedAt ?? tail?.event.timestamp;
      if (startedAt) {
        attachRunProgress(items, { startedAt, progress: turnProgress(), subagent: true }, () => assistantSpeakerHeader({
          key: `subagent:${current.selectionKey}`, revision: startedAt,
          sequence: tail?.sequence ?? current.launchTool?.sequence ?? 0,
          event: { id: current.selectionKey, sessionId: snapshot.sessionId, generation: snapshot.generation,
            timestamp: startedAt, type: "subagent.started", data: { agentId: current.id, model: current.model, modelName: current.modelName } },
          ownerAgent: current.timelineRecord,
        }, snapshot.session, { preferModelSpeaker: true }), current.id);
      }
    }
    return { source, items };
  }, null, {
    equals: (a, b) => a === b || Boolean(a && b && a.source === b.source && a.items.length === b.items.length &&
      a.items.every((item, i) => item.revision === b.items[i].revision &&
        item.event === b.items[i].event && item.detailError === b.items[i].detailError)),
  });

  const tasksInitialLoading = () =>
    sessionToolsView.online &&
    sessionToolsView.available.includes("tasks") &&
    !sessionToolsView.slots.tasks.data &&
    sessionToolsView.slots.tasks.loading;

  const emptyMessage = () => {
    if (!sessionToolsView.online && !mergedAgents().length && !sessionToolsView.available.includes("tasks")) {
      return "No subagents observed yet.";
    }
    if (props.query.trim()) return "No matching agents";
    return "No agents reported";
  };

  let origin: { binding: string; key: string; top: number } | undefined;
  function restoreList(list: HTMLDivElement) {
    const previous = origin;
    origin = undefined;
    if (!previous) return;
    queueMicrotask(() => {
      if (!list.isConnected || sessionToolsView.binding !== previous.binding) return;
      list.scrollTop = previous.top;
      const index = filteredAgents().findIndex(agent => agent.selectionKey === previous.key);
      const row = list.querySelectorAll<HTMLButtonElement>(".agent-list-row")[index];
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "nearest" });
    });
  }

  function returnToList() {
    props.actions().sessionTools.selectAgent(null);
    queueMicrotask(() => {
      const panel = document.getElementById("session-tools-panel");
      if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    });
  }

  function AgentList() {
    const list = <div ref={restoreList} class="registry-scroll agents-list" aria-label="Subagents">
      <Show when={sessionToolsView.selectedAgent?.token}>
        <p role="status">Linked subagent not found in the loaded history.</p>
        <Button class="button text-button" onClick={returnToList}>Back to all agents</Button>
      </Show>
      <Show when={!filteredAgents().length}>
        <EmptyState loading={tasksInitialLoading()} message={emptyMessage()} />
      </Show>
    </div> as HTMLDivElement;
    const buttons = mapArray(() => rows, agent => {
      const [visible, setVisible] = createSignal(false);
      const elapsed = createMemo(() => agentElapsed(agent, () => visible() ? now() : Date.now()));
      return <button
        ref={el => {
          visibility.set(el, setVisible);
          observer.observe(el);
          onCleanup(() => observer.unobserve(el));
        }}
        type="button"
        class="agent-list-row"
        data-progress={agent.progressState}
        onClick={() => {
          origin = { binding: sessionToolsView.binding, key: agent.selectionKey, top: list.scrollTop };
          props.actions().sessionTools.selectAgent({
            key: agent.selectionKey, id: agent.id, toolCallId: agent.toolCallId, label: agent.label,
          });
        }}
      >
        <span class="agent-list-top">
          <span class="session-tool-dot" data-progress={agent.progressState} role="img" aria-label={agent.status} />
          <strong class="agent-list-title" ref={textHint}>{agent.label}</strong>
          <Show when={elapsed()}>
            {value => <span class="agent-list-elapsed">{value()}</span>}
          </Show>
          <span class="agent-list-chevron" aria-hidden="true"><Icon name="forward" /></span>
        </span>
        <Show when={agent.meta} fallback={<AgentActivity text={agent.progressText} />}>
          {meta => <span class="agent-list-sub">
            <AgentActivity text={agent.progressText} />
            <span class="agent-list-meta" ref={textHint}>{meta()}</span>
          </span>}
        </Show>
      </button> as HTMLButtonElement;
    });
    createRenderEffect<HTMLButtonElement[]>(previous => {
      // mapArray can update its previous output array in place during a reorder.
      const next = buttons().slice();
      placeRows(list, previous, next);
      return next;
    }, []);
    return list;
  }

  return (
    <div class="agents-panel">
      <Show when={activeAgent()} fallback={<AgentList />}>
        {agent => {
          const [detailsOpen, setDetailsOpen] = createSignal(false);
          let detailsContent: HTMLDivElement | undefined;
          const elapsed = createMemo(() => agentElapsed(agent(), now));
          const details = () => metadataEntries(agent());
          const emptyText = () => {
            if (agent().progressState === "running") return "Waiting for subagent output\u2026";
            if (agent().error) return safe(agent().error);
            return "No conversation recorded in the loaded history window.";
          };
          return (
            <div class="subagent-detail">
              <div class="subagent-detail-header">
                <Button
                  class="button icon-button subagent-back"
                  ref={button => {
                    if (origin) queueMicrotask(() => button.focus({ preventScroll: true }));
                  }}
                  aria-label="Back to all agents"
                  onClick={returnToList}
                >
                  <Icon name="chevron" />
                </Button>
                <div class="subagent-detail-title">
                  <span class="subagent-header-icon" data-progress={agent().progressState} role="img" aria-label={agent().status}>
                    <Icon name="agents" />
                  </span>
                  <h3 ref={textHint}>{agent().label}</h3>
                  <Show when={elapsed()}>
                    {value => <span class="subagent-detail-elapsed">{value()}</span>}
                  </Show>
                </div>
                <Popover open={detailsOpen()} onOpenChange={setDetailsOpen} modal={false} preventScroll={false} placement="bottom-end" gutter={6}>
                  <PopoverTrigger
                    class="button icon-button subagent-details-trigger"
                    aria-label="Subagent details"
                    data-active={detailsOpen()}
                  >
                    <Icon name="info" />
                  </PopoverTrigger>
                  <Popover.Portal>
                    <Popover.Content
                      ref={detailsContent}
                      class="subagent-details-popover"
                      aria-label="Subagent details"
                      onCloseAutoFocus={(event: Event) => {
                        const focused = document.activeElement;
                        if (detailsOpen() || (focused instanceof HTMLElement && focused !== document.body && !detailsContent?.contains(focused))) {
                          event.preventDefault();
                        }
                      }}
                    >
                      <div class="subagent-details-popover-heading">
                        <Popover.Title>Details</Popover.Title>
                        <Popover.CloseButton class="button icon-button" aria-label="Close details">
                          <Icon name="close" />
                        </Popover.CloseButton>
                      </div>
                      <div class="subagent-details-popover-body">
                        <dl class="subagent-meta-list">
                          <dt>Status</dt>
                          <dd class="subagent-meta-status" data-progress={agent().progressState}>{agent().status}</dd>
                          <Show when={agent().model}>
                            <>
                              <dt>Model</dt>
                              <dd class="subagent-meta-model" title={agent().modelName && agent().modelName !== agent().model ? agent().model : undefined}>
                                <ModelBrandIcon provider={agent().provider} class="subagent-model-icon" />
                                <span>{agent().modelName || agent().model}</span>
                              </dd>
                            </>
                          </Show>
                          <Show when={agent().agentType}>
                            {type => (
                              <>
                                <dt>Type</dt>
                                <dd>{safe(type())}</dd>
                              </>
                            )}
                          </Show>
                          <For each={details()}>
                            {entry => (
                              <>
                                <dt>{entry.label}</dt>
                                <dd>{entry.value}</dd>
                              </>
                            )}
                          </For>
                        </dl>
                        <Show when={agent().description}>
                          {desc => <p class="subagent-detail-desc">{safe(desc())}</p>}
                        </Show>
                        <Show when={agent().error}>
                          {err => <pre class="subagent-detail-error">{safe(err())}</pre>}
                        </Show>
                        <Show when={agent().launchTool}>
                          {launchTool => (
                            <div class="subagent-detail-actions">
                              <Button
                                class="button compact subagent-launch-button"
                                aria-haspopup="dialog"
                                aria-controls="tool-dialog"
                                onClick={() => {
                                  setDetailsOpen(false);
                                  openSubagentTool(launchTool());
                                }}
                              >
                                View launch call
                              </Button>
                            </div>
                          )}
                        </Show>
                      </div>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover>
              </div>

              <div class="subagent-detail-body">
                <SubagentConversation
                  agentKey={agent().selectionKey}
                  items={conversation()?.items ?? []}
                  active={panelVisible() && !docHidden()}
                  loading={Boolean(activeHistory()?.loading || (activeHistory() === null && Boolean(agent().id || agent().toolCallId)))}
                  loadingEarlier={Boolean(activeHistory()?.loadingEarlier)}
                  hasEarlier={Boolean(activeHistory()?.hasEarlier)}
                  error={activeHistory()?.error ?? ""}
                  emptyText={emptyText()}
                  onLoadEarlier={following => { void props.actions().sessionTools.subagentHistory.loadEarlier(following); }}
                  onRetry={() => props.actions().sessionTools.subagentHistory.retry()}
                />
              </div>
            </div>
          );
        }}
      </Show>
    </div>
  );
}
