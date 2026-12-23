import { createMemo, createSignal, onCleanup, onMount, splitProps, Show, type JSX } from "solid-js";
import { Button } from "@kobalte/core/button";
import { LoadingPlaceholder } from "./loading.tsx";
import { SearchInput } from "./search-input.tsx";
import { SessionIndicator } from "./session-indicator.tsx";
import { textHint } from "../shared/text-hint.ts";
import { animateDisclosure } from "./disclosure.ts";
export { animateDisclosure, cancelDisclosure } from "./disclosure.ts";

export function toggleInventorySection(body: HTMLElement, event: MouseEvent, toggle: () => void, settled?: () => void) {
  animateDisclosure(body, body.inert, { resize: toggle, immediate: !event.detail, settled });
}

// Keep lazy children mounted through the exit frame, including a mid-fold reversal.
export function createInventoryFold(expanded: () => boolean, change: (open: boolean) => void) {
  const [closing, setClosing] = createSignal(false);
  let body!: HTMLElement;
  return {
    ref: (element: HTMLElement) => { body = element; },
    mounted: () => expanded() || closing(),
    toggle(event: MouseEvent) {
      toggleInventorySection(body, event, () => {
        const open = !expanded();
        if (!open) setClosing(true);
        change(open);
        if (open) setClosing(false);
      }, () => setClosing(false));
    },
  };
}

export function inventoryScrollEdges(viewport: HTMLElement, onScroll?: (offset: number) => void) {
  onMount(() => {
    let extent = 0, fade = 0;
    let previousTop = 0, previousBottom = 0;
    const update = (event?: Event) => {
      const offset = viewport.scrollTop;
      // A hidden list can emit a reset to zero; keep its saved reading position.
      if (event && onScroll && (offset || viewport.clientHeight)) onScroll(offset);
      const top = Math.min(fade, Math.max(0, offset));
      const bottom = Math.min(fade, Math.max(0, extent - offset));
      if (top === previousTop && bottom === previousBottom) return;
      previousTop = top;
      previousBottom = bottom;
      viewport.style.maskImage = top || bottom
        ? `linear-gradient(transparent, black ${top}px, black calc(100% - ${bottom}px), transparent)` : "";
    };
    const resize = new ResizeObserver(() => {
      const height = viewport.clientHeight;
      extent = viewport.scrollHeight - height;
      fade = Math.min(20, height / 2, extent);
      update();
    });
    resize.observe(viewport);
    // Observe the list containers, not individual rows, when filtering or expanding groups.
    for (const child of viewport.children) resize.observe(child);
    viewport.addEventListener("scroll", update, { passive: true });
    onCleanup(() => {
      resize.disconnect();
      viewport.removeEventListener("scroll", update);
    });
  });
}

interface InventoryRowProps extends Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "title" | "children"> {
  title: string;
  selected?: boolean;
  indicator?: { state: string; label: string };
  leading?: JSX.Element;
  leadingAction?: JSX.Element;
  meta?: JSX.Element;
  titleClass?: string;
  tooltip?: string | false;
  action?: JSX.Element;
  shellProps?: JSX.HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | boolean | undefined>;
}
export function InventoryRow(props: InventoryRowProps) {
  const [local, attributes] = splitProps(props, ["title", "selected", "indicator", "leading", "leadingAction", "meta", "titleClass", "tooltip", "class", "action", "shellProps"]);
  const indicator = createMemo(() => local.indicator);
  const row = <Button {...attributes} class={`inventory-row ${local.class ?? ""}`} aria-pressed={local.selected}>
    <span class="session-leading">
      <Show when={indicator()} fallback={local.leading}>{item =>
        <SessionIndicator state={item().state} label={item().label} />
      }</Show>
    </span>
    <span class={`card-title inventory-title ${local.titleClass ?? ""}`} ref={el => {
      if (local.tooltip !== false) textHint(el, () => local.tooltip || undefined);
    }}>{local.title}</span>
    {local.meta}
    <Show when={local.action}><span class="inventory-action-space" aria-hidden="true" /></Show>
  </Button>;
  return <Show when={local.shellProps || local.leadingAction || local.action} fallback={row}>
    <div {...local.shellProps} class={`inventory-row-shell ${local.shellProps?.class ?? ""}`}>{local.leadingAction}{row}{local.action}</div>
  </Show>;
}

export function InventorySidebar(props: JSX.HTMLAttributes<HTMLElement> & { loading?: boolean; loadingLabel?: string }) {
  const [local, attributes] = splitProps(props, ["class", "children", "loading", "loadingLabel"]);
  return <aside {...attributes} class={`inventory-sidebar ${local.class ?? ""}`} aria-busy={Boolean(local.loading)}>
    {local.children}
    <Show when={local.loading}><LoadingPlaceholder variant="sidebar" label={local.loadingLabel ?? "Refreshing list"} /></Show>
  </aside>;
}

export function InventoryToolbar(props: { searchId: string; label: string; placeholder?: string; heading?: string; icon: JSX.Element; children?: JSX.Element; value?: string; hidden?: boolean; onInput?: JSX.EventHandler<HTMLInputElement, InputEvent> }) {
  return <div class="panel-header sidebar-toolbar" hidden={props.hidden}>
    <label class="visually-hidden" for={props.searchId}>{props.label}</label>
    <div class="search-field" data-heading={props.heading}>{props.icon}<SearchInput id={props.searchId} placeholder={props.placeholder ?? "Search"}
      value={props.value ?? ""} onInput={props.onInput} /></div>
    {props.children}
  </div>;
}
