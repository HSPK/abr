import { createSignal } from "solid-js";
import type { TimelineAgentsSnapshot, TimelineItem } from "../../domain/types.ts";

export interface SubagentConversationHost {
  openTool(item: TimelineItem): void;
  renderEvent(item: TimelineItem, existing?: HTMLElement | null, toggleGroup?: (key: string) => void): HTMLElement;
  disposeEvent(element: HTMLElement | null): void;
  setEventActive(element: HTMLElement | null, active: boolean): void;
  anchorElement(item: TimelineItem, element: HTMLElement | null): HTMLElement | null | undefined;
  decorate(item: TimelineItem): TimelineItem;
  onMount?(item: TimelineItem): void;
}

export interface AgentSelectionTarget {
  token?: string;
  key?: string;
  id?: string;
  toolCallId?: string;
  label?: string;
}

const [snapshot, setSnapshot] = createSignal<TimelineAgentsSnapshot | null>(null);
const [host, setHost] = createSignal<SubagentConversationHost | null>(null);

export function setSubagentSnapshot(next: TimelineAgentsSnapshot | null): void {
  setSnapshot(next);
}

export function subagentSnapshot(): TimelineAgentsSnapshot | null {
  return snapshot();
}

export function setSubagentConversationHost(next: SubagentConversationHost | null): void {
  setHost(next);
}

export function subagentConversationHost(): SubagentConversationHost | null {
  return host();
}

export function openSubagentTool(item: TimelineItem): void {
  host()?.openTool(item);
}
