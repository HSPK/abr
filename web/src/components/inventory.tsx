import { createMemo, splitProps, Show, type JSX } from "solid-js";
import { Button } from "@kobalte/core/button";

interface InventoryRowProps extends Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "title" | "children"> {
  title: string;
  selected: boolean;
  avatar: JSX.Element;
  indicator: { state: string; label: string };
  meta?: JSX.Element;
  titleClass?: string;
  tooltip?: string;
  action?: JSX.Element;
}
export function InventoryRow(props: InventoryRowProps) {
  const [local, attributes] = splitProps(props, ["title", "selected", "avatar", "indicator", "meta", "titleClass", "tooltip", "class", "action"]);
  const indicator = createMemo(() => local.indicator);
  const row = <Button {...attributes} class={`inventory-row ${local.class ?? ""}`} aria-pressed={local.selected}>
    <span class="session-avatar inventory-avatar" aria-hidden="true">{local.avatar}</span>
    <span class={`card-title inventory-title ${local.titleClass ?? ""}`} title={local.tooltip}>{local.title}</span>
    {local.meta}
    <Show when={local.action}><span class="inventory-action-space" aria-hidden="true" /></Show>
    <span class="session-indicator" role="img" aria-label={indicator().label} data-state={indicator().state} />
  </Button>;
  return <Show when={local.action} fallback={row}><div class="inventory-row-shell">{row}{local.action}</div></Show>;
}

export function InventorySidebar(props: JSX.HTMLAttributes<HTMLElement> & { loading?: boolean }) {
  const [local, attributes] = splitProps(props, ["class", "children", "loading"]);
  return <aside {...attributes} class={`inventory-sidebar ${local.class ?? ""}`} aria-busy={Boolean(local.loading)}>
    {local.children}
    <Show when={local.loading}><div class="list-loading" role="status" aria-label="Refreshing list" /></Show>
  </aside>;
}

export function InventoryToolbar(props: { searchId: string; label: string; icon: JSX.Element; children?: JSX.Element; value?: string; onInput?: JSX.EventHandler<HTMLInputElement, InputEvent> }) {
  return <div class="sidebar-toolbar">
    <label class="visually-hidden" for={props.searchId}>{props.label}</label>
    <div class="search-field">{props.icon}<input id={props.searchId} type="search" placeholder="Search"
      autocomplete="off" spellcheck={false} value={props.value ?? ""} onInput={props.onInput} /></div>
    {props.children}
  </div>;
}
