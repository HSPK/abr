import { createMemo, splitProps, Show, type JSX } from "solid-js";
import { Button } from "@kobalte/core/button";
import { LoadingPlaceholder } from "./loading.tsx";
import { textHint } from "../shared/text-hint.ts";

interface InventoryRowProps extends Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "title" | "children"> {
  title: string;
  selected: boolean;
  avatar?: JSX.Element;
  leadingIndicator?: boolean;
  indicator: { state: string; label: string };
  meta?: JSX.Element;
  titleClass?: string;
  tooltip?: string;
  action?: JSX.Element;
  shellProps?: JSX.HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | boolean | undefined>;
}
export function InventoryRow(props: InventoryRowProps) {
  const [local, attributes] = splitProps(props, ["title", "selected", "avatar", "leadingIndicator", "indicator", "meta", "titleClass", "tooltip", "class", "action", "shellProps"]);
  const indicator = createMemo(() => local.indicator);
  const status = () => <span class="session-indicator" role="img" aria-label={indicator().label} data-state={indicator().state} />;
  const row = <Button {...attributes} class={`inventory-row ${local.class ?? ""}`} aria-pressed={local.selected}>
    <Show when={local.leadingIndicator} fallback={<span class="session-avatar inventory-avatar" aria-hidden="true">{local.avatar}</span>}>
      <span class="session-leading">{status()}</span>
    </Show>
    <span class={`card-title inventory-title ${local.titleClass ?? ""}`} ref={el => textHint(el, () => local.tooltip)}>{local.title}</span>
    {local.meta}
    <Show when={local.action}><span class="inventory-action-space" aria-hidden="true" /></Show>
    <Show when={!local.leadingIndicator}>{status()}</Show>
  </Button>;
  return <Show when={local.shellProps || local.action} fallback={row}><div {...local.shellProps} class={`inventory-row-shell ${local.shellProps?.class ?? ""}`}>{row}{local.action}</div></Show>;
}

export function InventorySidebar(props: JSX.HTMLAttributes<HTMLElement> & { loading?: boolean; loadingLabel?: string }) {
  const [local, attributes] = splitProps(props, ["class", "children", "loading", "loadingLabel"]);
  return <aside {...attributes} class={`inventory-sidebar ${local.class ?? ""}`} aria-busy={Boolean(local.loading)}>
    {local.children}
    <Show when={local.loading}><LoadingPlaceholder variant="sidebar" label={local.loadingLabel ?? "Refreshing list"} /></Show>
  </aside>;
}

export function InventoryToolbar(props: { searchId: string; label: string; icon: JSX.Element; children?: JSX.Element; value?: string; hidden?: boolean; onInput?: JSX.EventHandler<HTMLInputElement, InputEvent> }) {
  return <div class="panel-header sidebar-toolbar" hidden={props.hidden}>
    <label class="visually-hidden" for={props.searchId}>{props.label}</label>
    <div class="search-field">{props.icon}<input id={props.searchId} type="search" placeholder="Search"
      autocomplete="off" spellcheck={false} value={props.value ?? ""} onInput={props.onInput} /></div>
    {props.children}
  </div>;
}
