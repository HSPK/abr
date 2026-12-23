import { For, Show, children, createEffect, createMemo, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { Button, Icon } from "./index.ts";
import { SearchInput } from "./search-input.tsx";
import { PickerList, type SelectControlProps } from "./select-control.tsx";
import { shouldFocusMenuInput } from "../shared/menu-pointer.ts";
import { COMPACT_LAYOUT_QUERY } from "../shared/viewport.ts";
import "./filter-menu.css";

export interface FilterField {
  id: string; name: string; label: string; icon: string; value: string;
  menuId?: string; keywords?: string[]; showSelectedIcon?: boolean;
  options: SelectControlProps["options"]; change(value: string): void;
}

const compact = () => matchMedia(COMPACT_LAYOUT_QUERY).matches || matchMedia("(pointer: coarse)").matches;

function FilterChoices(props: { field: FilterField; trigger: HTMLButtonElement; keyboard: boolean; close(): void }) {
  let menu!: HTMLDivElement;
  const [stacked, setStacked] = createSignal(compact());
  let edge = 0, topEdge = 0, direction = 1;
  function position() {
    const parent = props.trigger.closest(".filter-menu")!.getBoundingClientRect();
    const rect = props.trigger.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = (viewport?.offsetTop ?? 0) + 8;
    const bottom = top + (viewport?.height ?? innerHeight) - 16;
    const right = (viewport?.offsetLeft ?? 0) + (viewport?.width ?? innerWidth) - 8;
    const width = 196;
    const left = parent.right + width > right && parent.left - width >= (viewport?.offsetLeft ?? 0) + 8;
    const side = !compact() && (left || parent.right + width <= right);
    direction = left ? -1 : 1;
    menu.toggleAttribute("data-left", left && side);
    setStacked(!side);
    menu.style.width = `${side ? width : parent.width}px`;
    menu.style.maxHeight = `${Math.max(80, bottom - top)}px`;
    edge = side && !left ? parent.right : parent.left;
    const height = menu.offsetHeight;
    topEdge = Math.max(top, Math.min(side ? rect.top - 6 : parent.top, bottom - height));
    menu.style.setProperty("--approach-height", `${height}px`);
    menu.style.setProperty("--approach-edge", `${edge}px`);
    menu.style.left = `${side && left ? edge - width : edge}px`;
    menu.style.top = `${topEdge}px`;
  }
  // Keep a diagonal path to the flyout without delaying vertical switches.
  function aim(event: PointerEvent) {
    if (stacked() || event.pointerType !== "mouse") return;
    menu.style.setProperty("--approach-width", `${Math.max(0, direction * (edge - event.clientX) - 1)}px`);
    menu.style.setProperty("--approach-y", `${event.clientY - topEdge}px`);
  }
  onMount(() => {
    position();
    const observer = new ResizeObserver(position);
    observer.observe(menu);
    observer.observe(props.trigger);
    props.trigger.addEventListener("pointermove", aim);
    window.visualViewport?.addEventListener("resize", position);
    if (stacked() && !props.keyboard) menu.querySelector("button")?.focus({ preventScroll: true });
    onCleanup(() => {
      observer.disconnect();
      props.trigger.removeEventListener("pointermove", aim);
      window.visualViewport?.removeEventListener("resize", position);
    });
  });
  return <div ref={menu} class="context-menu picker-popup filter-choices" data-stacked={stacked() ? "" : undefined}
    id={props.field.menuId}
    onPointerMove={event => {
      if (direction * (event.clientX - edge) >= 0 || direction * event.movementX <= 0) menu.style.removeProperty("--approach-width");
    }}
    onKeyDown={event => {
      if (event.isComposing || event.key !== "Tab" && event.key !== "ArrowLeft") return;
      if (event.key === "ArrowLeft" && event.target instanceof HTMLInputElement && event.target.value) return;
      event.preventDefault();
      props.close();
    }}>
    <PickerList label={props.field.label} searchPlaceholder={`${props.field.name}…`} value={props.field.value} options={props.field.options}
      autoFocus={props.keyboard} back={stacked() ? props.close : undefined}
      onChange={value => {
        const field = props.field;
        props.close();
        field.change(value ?? "");
      }} />
  </div>;
}

export function FilterMenu(props: {
  id: string; triggerId: string; label: string; open: boolean; dismiss(): void;
  fields: FilterField[]; filtered: boolean; reset(): void; resetId?: string; resetLabel?: string;
  extra?: { name: string; row: JSX.Element }; children?: JSX.Element;
}) {
  let panel!: HTMLElement;
  const footer = children(() => props.children);
  const [query, setQuery] = createSignal("");
  const [active, setActive] = createSignal<{ id: string; trigger: HTMLButtonElement; keyboard: boolean }>();
  function close(restore = false) {
    const trigger = active()?.trigger;
    setActive(undefined);
    if (restore) trigger?.focus({ preventScroll: true });
  }
  createEffect(on([() => props.open, () => props.label], () => { close(); setQuery(""); }));
  createEffect(on(() => props.open, open => {
    if (!open) return;
    const trigger = document.getElementById(props.triggerId)!;
    const sidebar = trigger.closest(".inventory-sidebar");
    const anchor = trigger.closest(".sidebar-toolbar") ?? trigger;
    const position = () => {
      const rect = trigger.getBoundingClientRect(), area = sidebar?.getBoundingClientRect();
      const viewport = window.visualViewport, left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
      const right = left + (viewport?.width ?? innerWidth), bottom = top + (viewport?.height ?? innerHeight);
      const width = Math.min(compact() ? 208 : 160, Math.min(area?.width ?? Infinity, right - left) - 16);
      const start = area && compact() ? area.left + (area.width - width) / 2 : rect.right - width;
      const bounds = anchor.getBoundingClientRect();
      const below = bottom - bounds.bottom - 16, above = bounds.top - top - 16;
      const flip = below < 120 && above > below;
      panel.style.width = `${width}px`;
      panel.style.left = `${Math.max(left + 8, Math.min(start, right - width - 8))}px`;
      panel.style.maxHeight = `${Math.max(80, flip ? above : below)}px`;
      panel.style.top = `${flip ? bounds.top - panel.offsetHeight - 8 : bounds.bottom + 8}px`;
    };
    const scroll = (event: Event) => {
      if (event.target instanceof Element && event.target.contains(trigger)) { close(); position(); }
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.contains(event.target) && !trigger.contains(event.target)) props.dismiss();
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    observer.observe(anchor);
    window.addEventListener("resize", position);
    window.visualViewport?.addEventListener("resize", position);
    document.addEventListener("scroll", scroll, true);
    document.addEventListener("pointerdown", outside);
    if (!sidebar || document.activeElement !== document.body) {
      panel.querySelector<HTMLElement>(shouldFocusMenuInput() ? "input" : ".context-item")?.focus({ preventScroll: true });
    }
    onCleanup(() => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("resize", position);
      document.removeEventListener("scroll", scroll, true);
      document.removeEventListener("pointerdown", outside);
    });
  }));
  const matches = (name: string) => name.toLowerCase().includes(query().trim().toLowerCase());
  const visible = createMemo(() => props.fields.filter(field => matches(field.name) || field.keywords?.some(matches)));
  const current = createMemo(() => visible().find(field => field.id === active()?.id));
  createEffect(() => { if (active() && !current()) close(); });
  const showExtra = () => props.extra && matches(props.extra.name);
  const focusFirst = () => panel.querySelector<HTMLElement>(".filter-fields button:not([hidden])")?.focus({ preventScroll: true });
  function reset() {
    close();
    setQuery("");
    props.reset();
    queueMicrotask(focusFirst);
  }
  return <Portal><section ref={panel} id={props.id} class="context-menu picker-popup filter-menu" role="dialog" aria-label={props.label}
    hidden={!props.open} onScroll={event => { if (event.target === event.currentTarget) close(); }}
    onKeyDown={event => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (active()) close(true);
        else {
          props.dismiss();
          document.getElementById(props.triggerId)?.focus({ preventScroll: true });
        }
      } else if (event.key === "Tab") {
        const items = [...panel.querySelectorAll<HTMLElement>("button:not(:disabled), input")].filter(el => el.getClientRects().length);
        const [first, last] = [items[0], items.at(-1)];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
    <div class="picker-search" onPointerEnter={() => close()}>
      <Icon name="search" />
      <SearchInput aria-label="Find a filter" placeholder="Add filter..."
        value={query()} onInput={event => { close(); setQuery(event.currentTarget.value); }}
        onKeyDown={event => {
          if (!event.isComposing && (event.key === "Enter" || event.key === "ArrowDown")) {
            event.preventDefault();
            focusFirst();
          }
        }} />
    </div>
    <div class="filter-fields">
      <For each={visible().map(field => field.id)}>{id => {
        const field = () => props.fields.find(item => item.id === id)!;
        const selected = () => field().options.find(item => item.value === field().value);
        const expanded = () => active()?.id === id;
        function open(trigger: HTMLButtonElement, keyboard: boolean) {
          if (expanded()) {
            if (keyboard) panel.querySelector<HTMLInputElement>(".filter-choices input")?.focus();
            return;
          }
          setActive({ id, trigger, keyboard });
        }
        return <Button id={id} class="context-item" aria-label={field().label} aria-description={selected()?.label}
            aria-haspopup="listbox" aria-expanded={expanded()} data-highlighted={expanded() ? "" : undefined}
            data-value={field().value} onPointerEnter={event => {
              if (event.pointerType !== "mouse" || compact()) return;
              open(event.currentTarget, false);
            }} onClick={event => open(event.currentTarget, event.detail === 0)}
            onKeyDown={event => {
              if (event.key !== "ArrowRight" && event.key !== "ArrowDown") return;
              event.preventDefault();
              open(event.currentTarget, true);
            }}>
            {(field().showSelectedIcon && selected()?.icon?.()) || <Icon name={field().icon} />}
            {field().name}<Icon name="chevron" />
          </Button>;
      }}</For>
      <div hidden={!showExtra()} onPointerEnter={() => close()}>{props.extra?.row}</div>
      <Show when={props.open && !visible().length && !showExtra()}><span class="picker-group" role="status">No matches</span></Show>
    </div>
    <div onPointerEnter={() => close()}>
      <Show when={footer() || props.filtered}><div class="context-separator" /></Show>
      {footer()}
      <Button id={props.resetId} class="context-item" hidden={!props.filtered} onClick={reset}>
        <Icon name="refresh" />{props.resetLabel ?? "Reset filters"}
      </Button>
    </div>
    <Show keyed when={current() && active()}>{opened =>
      <FilterChoices field={current()!} trigger={opened.trigger} keyboard={opened.keyboard} close={() => close(true)} />
    }</Show>
  </section></Portal>;
}
