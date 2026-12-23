import { Show, createEffect, createMemo, on, onCleanup, onMount } from "solid-js";
import { Button, EmptyState } from "../../components/index.ts";
import { conversationAfter, conversationGap, messageText, type TimelineItem } from "../../domain/model.ts";
import { VirtualList } from "../timeline/virtual-list.ts";
import { animateCompletedActivity, toggleToolGroup } from "../timeline/presentation.ts";
import { historyEdgeDistance, needsHistoryHeadroom } from "../timeline/history-viewport.ts";
import { groupToolActivities } from "../../domain/tool-groups.ts";
import { subagentConversationHost } from "./subagent-store.ts";

export function SubagentConversation(props: {
  agentKey: string;
  items: readonly TimelineItem[];
  active: boolean;
  loading?: boolean;
  loadingEarlier?: boolean;
  hasEarlier?: boolean;
  error?: string;
  emptyText: string;
  onLoadEarlier: (following: boolean) => void;
  onRetry?: () => void;
}) {
  let viewport!: HTMLDivElement;
  let emptyEl!: HTMLDivElement;
  let list: VirtualList<TimelineItem> | undefined;
  let lastAgentKey = "";
  let fillFrame = 0;

  function fillViewport() {
    if (fillFrame || !props.active || !props.hasEarlier || props.loading || props.loadingEarlier || props.error) return;
    fillFrame = requestAnimationFrame(() => {
      fillFrame = 0;
      if (!list?.canLayout() || list.hasPendingItems || !props.active || !props.hasEarlier || props.loading || props.loadingEarlier || props.error) return;
      const height = viewport.clientHeight;
      if (list.following ? needsHistoryHeadroom(list.totalHeight, height)
        : list.scrollDirection === "older" && list.scrollTop < historyEdgeDistance(height)) {
        props.onLoadEarlier(list.following);
      }
    });
  }

  onMount(() => {
    const host = subagentConversationHost();
    if (!host) return;
    list = new VirtualList<TimelineItem>({
      viewport,
      empty: emptyEl,
      origin: "end",
      render: (item, existing) => host.renderEvent(item, existing, key => {
        const current = list;
        if (current) toggleToolGroup(current, key, anchor => {
          current.setItems(groupToolActivities(props.items, current.openItems), { anchor });
        });
      }),
      dispose: host.disposeEvent,
      estimate: (item) => item.agentTask ? 32 : item.speakerHeader ? item.runProgress ? 64 : 40 : item.tool ? 28
        : item.event.type === "assistant.message" ? 90 + Math.min(350, (item.messageText ?? messageText(item.event.data)).length / 3) : 70,
      rowGap: conversationGap,
      rowAfter: conversationAfter,
      endPadding: 16,
      canAnchor: (item) => !item.speakerHeader && !item.toolGroup?.expanded,
      anchorElement: host.anchorElement,
      overscan: 6,
      maximum: 300,
      cacheLimit: 800,
      cacheCost: (item) => item.tool || item.agentTask || item.speakerHeader ? 1 : 8,
      onMount: (item) => { if (props.active) host.onMount?.(item); },
      onItemActive: (element, active) => host.setEventActive(element, active),
      onScroll: fillViewport,
      onLayout: fillViewport,
    });
    const controller = new AbortController();
    const fontLayout = () => { if (!controller.signal.aborted) list?.requestLayout(); };
    document.fonts.ready.then(fontLayout);
    document.fonts.addEventListener("loadingdone", fontLayout, { signal: controller.signal });
    list.setVisible(props.active);
    lastAgentKey = props.agentKey;
    list.setItems(groupToolActivities(props.items), { follow: true });
    onCleanup(() => {
      controller.abort();
      list?.dispose();
      cancelAnimationFrame(fillFrame);
      list = undefined;
    });
  });

  createEffect(on(() => props.active, (active) => {
    list?.setVisible(active);
  }, { defer: true }));

  const selectedKey = createMemo(() => props.agentKey);
  createEffect(on(() => [selectedKey(), props.items] as const, ([agentKey, items]) => {
    if (!list) return;
    const switched = agentKey !== lastAgentKey;
    lastAgentKey = agentKey;
    if (switched) list.clear();
    const rows = groupToolActivities(items, list.openItems);
    const fold = !switched && props.active ? animateCompletedActivity(list, rows) : undefined;
    list.setItems(rows, { follow: switched || list.following });
    fold?.();
  }, { defer: true }));

  return (
    <div class="subagent-history">
      <Show when={props.loadingEarlier}>
        <div class="panel-history-notice" role="status">Loading earlier messages…</div>
      </Show>
      <Show when={props.error && props.items.length > 0}>
        <div class="subagent-history-banner subagent-history-error" role="alert">
          <span>{props.error}</span>
          <Show when={props.onRetry}>
            <Button class="button compact" onClick={() => props.onRetry?.()}>Retry</Button>
          </Show>
        </div>
      </Show>
      <div
        ref={viewport}
        class="events subagent-events"
        role="log"
        aria-label="Subagent conversation"
        aria-busy={Boolean(props.loading || props.loadingEarlier)}
        tabindex="0"
      >
        <div ref={emptyEl} class="empty-state empty-copy empty-state-overlay subagent-empty">
          {props.loading || props.loadingEarlier || props.error ? "" : props.emptyText}
        </div>
      </div>
      <Show when={!props.loading && props.error && !props.items.length}>
        <EmptyState
          layout="overlay"
          role="alert"
          message={props.error}
          actions={props.onRetry ? <Button class="button compact" onClick={() => props.onRetry?.()}>Retry</Button> : undefined}
        />
      </Show>
    </div>
  );
}
