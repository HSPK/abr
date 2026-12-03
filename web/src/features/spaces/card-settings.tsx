import { For, Show } from "solid-js";
import { Icon } from "../../components/index.ts";
import { InlineForm } from "./forms.tsx";

export type CardAction = "item" | "group" | "link" | "handoff" | "remove";
export function CardSettings(props: {
  count: number; frame: boolean; groupable: boolean; busy: boolean; stale: boolean; error: string;
  links: { id: string; label: string }[]; choose(type: CardAction): void; copy(): void; unlink(id: string): void; close(): void;
}) {
  const action = (label: string, icon: string, run: () => void, disabled = false) =>
    <button class="button" type="button" disabled={props.busy || props.stale || disabled} onClick={run}><Icon name={icon} />{label}</button>;
  return <InlineForm title="Item settings" busy={props.busy} close={props.close}>
    <div class="space-card-settings">
      <Show when={props.count > 1}><span class="space-muted">{props.count} selected</span></Show>
      <Show when={props.count === 1}>{action("Item details", "settings", () => props.choose("item"))}</Show>
      <Show when={props.count === 2}>{action("Link selection", "spaces", () => props.choose("link"))}</Show>
      <Show when={props.groupable}>{action("Frame selection", "grid", () => props.choose("group"))}</Show>
      <Show when={props.frame}>{action("Copy focus link", "copy", props.copy)}</Show>
      {action("Hand off", "agents", () => props.choose("handoff"), props.count > 64)}
      {action("Remove", "trash", () => props.choose("remove"), props.count > 64)}
      <For each={props.links}>{l => action(`Unlink: ${l.label}`, "close", () => props.unlink(l.id))}</For>
      <Show when={props.stale || props.error}><p role="alert" class="space-warning">{props.error || "Space changed. Close and review the current items."}</p></Show>
      <button class="button" type="button" disabled={props.busy} onClick={props.close}><Icon name="close" />Close</button>
    </div>
  </InlineForm>;
}
