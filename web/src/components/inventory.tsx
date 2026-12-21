import { createMemo, onCleanup, onMount, splitProps, Show, type JSX } from "solid-js";
import { Button } from "@kobalte/core/button";
import { LoadingPlaceholder } from "./loading.tsx";
import { textHint } from "../shared/text-hint.ts";

const folds = new WeakMap<HTMLElement, Animation>();

export function toggleInventorySection(body: HTMLElement, event: MouseEvent, toggle: () => void, reveal?: () => void) {
  const previous = folds.get(body);
  if (!event.detail || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    previous?.cancel();
    folds.delete(body);
    body.removeAttribute("data-folding");
    toggle();
    return;
  }

  // Start a reversal from the current frame, not the previous destination.
  const style = getComputedStyle(body);
  const closed = { height: "0px", opacity: "0", marginTop: "0px", marginBottom: "0px" };
  const frame = () => ({
    height: `${body.getBoundingClientRect().height}px`, opacity: style.opacity,
    marginTop: style.marginTop, marginBottom: style.marginBottom,
  });
  const from = body.inert && !previous ? closed : frame();
  previous?.cancel();
  body.setAttribute("data-folding", "");
  toggle();
  const to = body.inert ? closed : frame();
  const animation = body.animate([from, to], {
    duration: body.inert ? 130 : 170, easing: "cubic-bezier(.2, .8, .2, 1)", fill: "both",
  });
  folds.set(body, animation);
  animation.onfinish = () => {
    if (folds.get(body) !== animation) return;
    folds.delete(body);
    animation.cancel();
    body.removeAttribute("data-folding");
    if (!body.inert) reveal?.();
  };
}

export function inventoryScrollEdges(viewport: HTMLElement) {
  onMount(() => {
    let extent = 0, fade = 0;
    let previousTop = 0, previousBottom = 0;
    const update = () => {
      const offset = viewport.scrollTop;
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
  meta?: JSX.Element;
  titleClass?: string;
  tooltip?: string;
  action?: JSX.Element;
  shellProps?: JSX.HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | boolean | undefined>;
}
export function InventoryRow(props: InventoryRowProps) {
  const [local, attributes] = splitProps(props, ["title", "selected", "indicator", "leading", "meta", "titleClass", "tooltip", "class", "action", "shellProps"]);
  const indicator = createMemo(() => local.indicator);
  const row = <Button {...attributes} class={`inventory-row ${local.class ?? ""}`} aria-pressed={local.selected}>
    <span class="session-leading">
      <Show when={indicator()} fallback={local.leading}>{item =>
        <span class="session-indicator" role="img" aria-label={item().label} data-state={item().state} />
      }</Show>
    </span>
    <span class={`card-title inventory-title ${local.titleClass ?? ""}`} ref={el => textHint(el, () => local.tooltip)}>{local.title}</span>
    {local.meta}
    <Show when={local.action}><span class="inventory-action-space" aria-hidden="true" /></Show>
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

export function InventoryToolbar(props: { searchId: string; label: string; heading?: string; icon: JSX.Element; children?: JSX.Element; value?: string; hidden?: boolean; onInput?: JSX.EventHandler<HTMLInputElement, InputEvent> }) {
  return <div class="panel-header sidebar-toolbar" hidden={props.hidden}>
    <label class="visually-hidden" for={props.searchId}>{props.label}</label>
    <div class="search-field" data-heading={props.heading}>{props.icon}<input id={props.searchId} type="search" placeholder="Search"
      autocomplete="off" spellcheck={false} value={props.value ?? ""} onInput={props.onInput} /></div>
    {props.children}
  </div>;
}
