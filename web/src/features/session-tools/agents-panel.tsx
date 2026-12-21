import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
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

function parseMs(value?: string): number {
  if (!value) return Number.NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function settledDurationMs(durationMs?: number, startedAt?: string, endedAt?: string): number | undefined {
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) return durationMs;
  const start = parseMs(startedAt);
  const end = parseMs(endedAt);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start;
  return undefined;
}

function buildMergedAgent(
  row: TaskInspectionRow | undefined,
  record: AgentRecord | undefined,
  launchTools: ReadonlyMap<string, TimelineItem> | undefined,
): MergedAgent {
  const selectionKey = record?.key || `task:${row!.id}`;
  const id = record?.id ?? row?.id;
  const label = safe(record?.displayName || record?.name || row?.displayName || record?.label || row?.agentType || "Subagent");
  const status = record?.state && record.state !== "Unknown"
    ? normalizeStatus(record.state)
    : normalizeStatus(row?.status);
  const progressState = toProgressState(status);
  const model = row?.resolvedModel || record?.model || row?.model;
  const modelName = resolveModelDisplayName(model, undefined, sessionToolsView.models);
  const provider = resolveModelProvider(model, modelName);
  const startedAt = record?.startedAt || row?.startedAt;
  const endedAt = record?.endedAt || row?.completedAt;
  const durationMs = settledDurationMs(record?.durationMs, startedAt, endedAt);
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
    launchTool: record ? launchTools?.get(record.key) : undefined,
    timelineRecord: record,
  };
}

function agentElapsed(agent: MergedAgent, nowMs: number): string {
  if (agent.progressState === "running") {
    const start = parseMs(agent.startedAt);
    return Number.isFinite(start) ? formatElapsedHMS(Math.max(0, nowMs - start)) : "";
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

  const mergedAgents = createMemo<MergedAgent[]>(() => {
    const data = sessionToolsView.slots.tasks.data;
    const taskRows = data?.kind === "tasks" ? data.rows.filter(row => row.type === "agent") : [];
    const snapshot = activeSnapshot();
    const timelineAgents = snapshot?.agents ?? [];
    const launchTools = snapshot?.launchTools;

    const tasksById = new Map<string, TaskInspectionRow>();
    for (const row of taskRows) tasksById.set(row.id, row);

    const consumedTaskIds = new Set<string>();
    const list: MergedAgent[] = [];

    for (const record of timelineAgents) {
      const matchedRow = record.id ? tasksById.get(record.id) : undefined;
      if (matchedRow) consumedTaskIds.add(matchedRow.id);
      list.push(buildMergedAgent(matchedRow, record, launchTools));
    }

    for (const row of taskRows) {
      if (consumedTaskIds.has(row.id)) continue;
      list.push(buildMergedAgent(row, undefined, launchTools));
    }

    return list.sort((left, right) => {
      const runningDiff = Number(right.progressState === "running") - Number(left.progressState === "running");
      if (runningDiff !== 0) return runningDiff;
      const leftStart = parseMs(left.startedAt);
      const rightStart = parseMs(right.startedAt);
      if (Number.isFinite(leftStart) && Number.isFinite(rightStart) && leftStart !== rightStart) {
        return rightStart - leftStart;
      }
      if (Number.isFinite(rightStart) !== Number.isFinite(leftStart)) {
        return Number(Number.isFinite(rightStart)) - Number(Number.isFinite(leftStart));
      }
      return left.selectionKey.localeCompare(right.selectionKey);
    });
  });

  const activeAgent = createMemo<MergedAgent | null>(() => {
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

  const filteredAgents = createMemo(() => {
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
    if (current) return current.progressState === "running" && Number.isFinite(parseMs(current.startedAt));
    return filteredAgents().some(agent => agent.progressState === "running" && Number.isFinite(parseMs(agent.startedAt)));
  };

  const now = useSecondClock(hasVisibleRunning);

  const observedAgents = createMemo(() => {
    const snapshot = activeSnapshot();
    if (!snapshot) return undefined;
    const subagentEntries = activeHistory()?.entries ?? [];
    const directory = new AgentDirectory(Math.max(64, snapshot.entries.length + subagentEntries.length + snapshot.agents.length + 16));
    directory.observe(snapshot.entries, snapshot.mergeConnectionGenerations);
    if (subagentEntries.length) directory.observe(subagentEntries, snapshot.mergeConnectionGenerations);
    return directory;
  });

  const conversationItems = createMemo<TimelineItem[]>(() => {
    const current = activeAgent();
    const snapshot = activeSnapshot();
    const history = activeHistory();
    if (!current || !snapshot) return [];
    const subagentEntries = history?.entries ?? [];
    const agents = observedAgents();
    if (agents && current.model) {
      const record = current.timelineRecord?.key
        ? agents.records.get(current.timelineRecord.key)
        : [...agents.records.values()].find(candidate =>
            (current.id && candidate.id === current.id) || (current.toolCallId && candidate.toolCallId === current.toolCallId));
      if (record && !record.model) record.model = current.model;
    }
    const host = subagentConversationHost();
    const projected = projectSubagentTimeline(
      subagentEntries,
      { id: current.id, toolCallId: current.toolCallId },
      {
        mergeConnectionGenerations: snapshot.mergeConnectionGenerations,
        sessionIdle: snapshot.sessionIdle,
        agents,
      },
    ).map(item => host ? host.decorate(item) : item);
    const isRunning = current.progressState === "running";
    const items = presentTimeline(projected, snapshot.session, { preferModelSpeaker: true });
    if (isRunning && (items.length > 0 || projected.length > 0 || (history?.loaded && !history.loading))) {
      const tail = items.at(-1) ?? projected.at(-1);
      const startedAt = current.startedAt ?? tail?.event.timestamp;
      if (startedAt) {
        const progress = subagentTurnProgress(subagentEntries, { id: current.id, toolCallId: current.toolCallId });
        attachRunProgress(items, { startedAt, progress, subagent: true }, () => assistantSpeakerHeader({
          key: `subagent:${current.selectionKey}`, revision: startedAt,
          sequence: tail?.sequence ?? current.launchTool?.sequence ?? 0,
          event: { id: current.selectionKey, sessionId: snapshot.sessionId, generation: snapshot.generation,
            timestamp: startedAt, type: "subagent.started", data: { agentId: current.id, model: current.model, modelName: current.modelName } },
          ownerAgent: current.timelineRecord,
        }, snapshot.session, { preferModelSpeaker: true }), current.id);
      }
    }
    return items;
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

  return (
    <div class="agents-panel">
      <Show
        when={activeAgent()}
        fallback={
          <div ref={restoreList} class="registry-scroll agents-list" aria-label="Subagents">
            <Show when={sessionToolsView.selectedAgent?.token}>
              <p role="status">Linked subagent not found in the loaded history.</p>
              <Button class="button text-button" onClick={returnToList}>Back to all agents</Button>
            </Show>
            <For each={filteredAgents()}>
              {agent => {
                const elapsed = () => agentElapsed(agent, now());
                const metaLabel = () => agent.modelName || agent.agentType || "";
                return (
                  <button
                    type="button"
                    class="agent-list-row"
                    data-progress={agent.progressState}
                    onClick={event => {
                      origin = { binding: sessionToolsView.binding, key: agent.selectionKey, top: event.currentTarget.parentElement!.scrollTop };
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
                    <Show when={agent.progressText || metaLabel()}>
                      <span class="agent-list-sub">
                        <Show when={agent.progressText}>
                          <span class="agent-list-activity" ref={textHint}>{agent.progressText}</span>
                        </Show>
                        <Show when={metaLabel()}>
                          {meta => <span class="agent-list-meta" ref={textHint}>{meta()}</span>}
                        </Show>
                      </span>
                    </Show>
                  </button>
                );
              }}
            </For>
            <Show when={!filteredAgents().length}>
              <EmptyState loading={tasksInitialLoading()} message={emptyMessage()} />
            </Show>
          </div>
        }
      >
        {agent => {
          const [detailsOpen, setDetailsOpen] = createSignal(false);
          let detailsContent: HTMLDivElement | undefined;
          const elapsed = () => agentElapsed(agent(), now());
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
                  items={conversationItems()}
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
