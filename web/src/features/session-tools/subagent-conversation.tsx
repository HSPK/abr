import { createEffect, on, onCleanup, onMount } from "solid-js";
import { conversationAfter, conversationGap, messageText, type TimelineItem } from "../../domain/model.ts";
import { VirtualList } from "../timeline/virtual-list.ts";
import "../timeline/panel.css";
import { subagentConversationHost } from "./subagent-store.ts";

export function SubagentConversation(props: {
  agentKey: string;
  items: readonly TimelineItem[];
  active: boolean;
  emptyText: string;
}) {
  let viewport!: HTMLDivElement;
  let emptyEl!: HTMLDivElement;
  let list: VirtualList<TimelineItem> | undefined;
  let lastAgentKey = "";

  onMount(() => {
    const host = subagentConversationHost();
    if (!host) return;
    list = new VirtualList<TimelineItem>({
      viewport,
      empty: emptyEl,
      origin: "start",
      render: (item, existing) => host.renderEvent(item, existing),
      dispose: host.disposeEvent,
      estimate: (item) => item.runningRow ? 32 : item.agentTask ? 38 : item.speakerHeader ? 32 : item.tool ? 28
        : item.event.type === "assistant.message" ? 90 + Math.min(350, (item.messageText ?? messageText(item.event.data)).length / 3) : 70,
      inlineWidth: (item) => item.tool && !item.agentTask && !item.runningRow ? host.toolWidth(item.tool.toolName ?? "Tool call") : null,
      inlineInsets: (style) => ({
        start: parseFloat(style.getPropertyValue("--message-inset-start")),
        end: parseFloat(style.getPropertyValue("--message-inset-end")),
      }),
      rowGap: conversationGap,
      rowAfter: conversationAfter,
      endPadding: 16,
      canAnchor: (item) => !item.speakerHeader && !item.runningRow,
      anchorElement: host.anchorElement,
      overscan: 6,
      maximum: 300,
      cacheLimit: 800,
      cacheCost: (item) => item.tool || item.agentTask || item.runningRow ? 1 : 8,
      onMount: (item) => { if (props.active) host.onMount?.(item); },
      onItemActive: (element, active) => host.setEventActive(element, active),
    });
    const controller = new AbortController();
    const fontLayout = () => { if (!controller.signal.aborted) list?.requestLayout(); };
    document.fonts.ready.then(fontLayout);
    document.fonts.addEventListener("loadingdone", fontLayout, { signal: controller.signal });
    list.setVisible(props.active);
    lastAgentKey = props.agentKey;
    list.setItems([...props.items], { follow: true });
    onCleanup(() => {
      controller.abort();
      list?.dispose();
      list = undefined;
    });
  });

  createEffect(on(() => props.active, (active) => {
    list?.setVisible(active);
  }, { defer: true }));

  createEffect(on(() => [props.agentKey, props.items] as const, ([agentKey, items]) => {
    if (!list) return;
    const switched = agentKey !== lastAgentKey;
    lastAgentKey = agentKey;
    if (switched) list.clear();
    list.setItems([...items], { follow: switched || list.following });
  }, { defer: true }));

  return (
    <div class="panel-history subagent-history">
      <div
        ref={viewport}
        class="events subagent-events"
        role="log"
        aria-label="Subagent conversation"
        tabindex="0"
      >
        <div ref={emptyEl} class="empty-state empty-copy empty-state-overlay subagent-empty">{props.emptyText}</div>
      </div>
    </div>
  );
}
