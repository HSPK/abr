import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import { createVirtualizer, defaultRangeExtractor, type VirtualItem } from "@tanstack/solid-virtual";
import { Select } from "@kobalte/core/select";
import { Combobox, useComboboxContext, type ComboboxRootItemComponentProps, type ComboboxTriggerMode } from "@kobalte/core/combobox";
import { Popover, usePopoverContext } from "@kobalte/core/popover";
import { Icon, PopoverTrigger } from "./index.ts";
import { shouldFocusMenuInput, stabilizeMenuPointer } from "../shared/menu-pointer.ts";
import "./select-control.css";

interface Choice {
  value: string; label: string; detail?: string; disabled?: boolean; icon?: () => JSX.Element;
  group?: string; hint?: string; suffix?: () => JSX.Element;
}
// Kobalte interpolates collection keys into quoted attribute selectors.
const optionKey = (option: Choice) => `option:${encodeURIComponent(option.value)}`;
interface Option extends Omit<Choice, "value"> { key: string; value: string | undefined }

const popupMount = (trigger?: HTMLElement) => trigger?.closest<HTMLElement>('dialog, .modal[role="dialog"]') ?? undefined;
export function createSelectGroup() {
  const [active, setActive] = createSignal<string>();
  return (id: string) => ({
    id,
    get open() { return active() === id; },
    onOpenChange(open: boolean) {
      if (open || active() === id) setActive(open ? id : undefined);
    },
  });
}

export interface SelectControlProps {
  id: string;
  label: string;
  triggerLabel?: string;
  title?: string;
  options: Choice[];
  value: string | undefined;
  onChange: (value: string | undefined) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  placeholder?: string;
  clearable?: boolean;
  disabled?: boolean;
  required?: boolean;
  invalid?: boolean;
  describedBy?: string;
  popupOwner?: string;
  contentClass?: string;
  sameWidth?: boolean;
}

// Mount the full listbox only when the trigger is used.
export function DeferredSelect(props: SelectControlProps & { showLabel?: boolean }) {
  const [activation, setActivation] = createSignal<"focus" | "open">();
  const selected = createMemo(() => {
    const value = props.value;
    return props.options.find(option => option.value === value);
  });
  const trigger = () =>
    <button type="button" id={props.id} class="select-control-trigger" title={props.title} data-value={props.value}
      data-placeholder-shown={!selected() ? "" : undefined}
      aria-label={props.label} aria-description={selected()?.label} aria-haspopup="listbox" aria-expanded="false" disabled={props.disabled}
      onFocus={event => { if (event.currentTarget.matches(":focus-visible")) setActivation("focus"); }}
      onClick={() => setActivation("open")}>
      {props.showLabel ? <>
        <span classList={{ "select-icon-label": !!selected()?.icon }}>
          {selected()?.icon?.()}<span>{props.triggerLabel ?? selected()?.label ?? props.placeholder ?? "Choose…"}</span>
        </span>
        <span><Icon name="chevron" /></span>
      </> : selected()?.icon?.() ?? selected()?.label}
    </button>;
  return <>{activation() ?
    <SelectControl {...props} activation={activation()} onRelease={() => setActivation(undefined)} /> :
    props.showLabel ? <div class="select-control">{trigger()}</div> : trigger()
  }</>;
}

export function SelectControl(props: SelectControlProps & { activation?: "focus" | "open"; onRelease?: () => void }) {
  const [localOpen, setOpen] = createSignal(false);
  const open = () => props.open ?? localOpen();
  let trigger!: HTMLButtonElement;
  let content: HTMLDivElement | undefined;
  const options = createMemo<Option[]>(() => [
    ...(props.clearable ? [{ key: "unset", value: undefined, label: props.placeholder ?? "Choose…" }] : []),
    ...props.options.map(option => ({ ...option, key: optionKey(option) })),
  ]);
  const selected = createMemo(() => {
    const value = props.value;
    return value === undefined ? null : options().find(option => option.value === value) ?? null;
  });
  if (props.activation) onMount(() => {
    if (props.activation === "open") setOpen(true);
    else trigger.focus({ preventScroll: true });
  });
  // Kobalte restores focus asynchronously on close. Keep the live trigger
  // through that handoff, including a blur back into the listbox.
  function releaseIfIdle() {
    if (!props.onRelease || open()) return;
    queueMicrotask(() => {
      if (trigger.isConnected && !open() && document.activeElement !== trigger) props.onRelease?.();
    });
  }
  createEffect(() => {
    if (!props.disabled) return;
    if (props.open) props.onOpenChange?.(false);
    setOpen(false);
    releaseIfIdle();
  });
  return <Select<Option> class="select-control" options={options()} optionValue="key" optionTextValue="label" optionDisabled="disabled"
    value={selected()} onChange={option => {
      // Reconciliation can repeat or remove the current option; clearing uses the unset option.
      if (option && !option.disabled && option.value !== props.value) props.onChange(option.value);
    }}
    open={open()} onOpenChange={value => {
      const restore = !value && content?.contains(document.activeElement);
      setOpen(value);
      // Return focus before an older menu finishes its exit transition.
      if (restore) trigger.focus({ preventScroll: true });
      props.onOpenChange?.(value);
    }} disabled={props.disabled} required={props.required}
    validationState={props.invalid ? "invalid" : "valid"} disallowEmptySelection
    placeholder={props.placeholder ?? "Choose…"} modal={false} preventScroll={false}
    placement="bottom-start" gutter={4} fitViewport overflowPadding={8} sameWidth={props.sameWidth ?? true}
    itemComponent={item => <Select.Item item={item.item} class="select-control-option" data-value={item.item.rawValue.value}
      title={item.item.rawValue.hint} aria-description={item.item.rawValue.hint}>
      <Select.ItemLabel classList={{ "select-icon-label": !!item.item.rawValue.icon }}>
        {item.item.rawValue.icon?.()}<span>{item.item.rawValue.label}</span>{item.item.rawValue.detail && <small>{item.item.rawValue.detail}</small>}
      </Select.ItemLabel>
      <Select.ItemIndicator><Icon name="check" /></Select.ItemIndicator>
    </Select.Item>}>
    <Select.Trigger ref={trigger} id={props.id} class="select-control-trigger" title={props.title} aria-label={props.label} data-value={props.value}
      aria-describedby={props.describedBy} aria-invalid={Boolean(props.invalid)}
      onBlur={() => { if (!content?.isConnected) releaseIfIdle(); }}>
      <Select.Value<Option> classList={{ "select-icon-label": !!selected()?.icon }}>
        {state => <>{state.selectedOption()?.icon?.()}<span>{props.triggerLabel ?? state.selectedOption()?.label ?? props.placeholder ?? "Choose…"}</span></>}
      </Select.Value>
      <Select.Icon><Icon name="chevron" /></Select.Icon>
    </Select.Trigger>
    <Select.Portal mount={popupMount(trigger)}><Select.Content ref={content} onCloseAutoFocus={releaseIfIdle}
      class={`select-control-content ${props.contentClass ?? ""}`} data-kb-top-layer="" data-popup-owner={props.popupOwner}>
      <Select.Listbox ref={stabilizeMenuPointer} class="select-control-options" aria-label={props.label} />
    </Select.Content></Select.Portal>
  </Select>;
}

function keepSearchFocus(event: MouseEvent) {
  if (event.button === 0 && event.target instanceof Element && event.target.closest('[role="option"]')) event.preventDefault();
}

// Kobalte synchronously focuses the input after trigger clicks and option changes,
// even when the user never tapped the field. Block only that focus transfer.
function preventTouchRefocus(input: HTMLInputElement) {
  if (shouldFocusMenuInput() || document.activeElement === input || input.inert) return;
  input.inert = true;
  queueMicrotask(() => { input.inert = false; });
}

function SearchOptions(props: { label: string }) {
  return <>
    <Combobox.Listbox class="select-control-options" aria-label={props.label} ref={stabilizeMenuPointer} onMouseDown={keepSearchFocus} />
    <span class="select-control-empty" role="status">No matches</span>
  </>;
}

function selectedChoice(props: { options: Choice[]; value?: string }) {
  const value = props.value;
  return value === undefined ? null : props.options.find(option => option.value === value) ?? null;
}

const searchText = new WeakMap<Choice, Pick<Choice, "label" | "detail" | "group" | "hint"> & { text: string }>();
function createSearchFilter() {
  let previous = "", needle = "";
  return (option: Choice, query: string) => {
    if (query !== previous) {
      previous = query;
      needle = query.trim().toLowerCase();
    }
    if (!needle) return true;
    // Read the fields even on cache hits so reactive edits still invalidate the filter.
    const { label, detail, group, hint } = option;
    let cached = searchText.get(option);
    if (!cached || cached.label !== label || cached.detail !== detail || cached.group !== group || cached.hint !== hint) {
      cached = { label, detail, group, hint, text: [label, detail, group, hint].join(" ").toLowerCase() };
      searchText.set(option, cached);
    }
    return cached.text.includes(needle);
  };
}

function SearchItem(props: ComboboxRootItemComponentProps<Choice> & {
  virtual?: VirtualItem; measure?(element: HTMLLIElement): void;
}) {
  const option = () => props.item.rawValue;
  const context = useComboboxContext();
  const position = props.virtual && {
    get id() { return context.generateId(`option-${props.item.index}`); },
    get "data-index"() { return props.item.index; },
    get style() { return { transform: `translateY(${props.virtual!.start}px)` }; },
    ref: props.measure,
  };
  return <Combobox.Item {...position} item={props.item} class="select-control-option" data-value={option().value} title={option().hint} aria-description={option().hint}>
    <Combobox.ItemLabel class="select-icon-label">
      {option().icon?.()}<span>{option().label}{option().detail && <small>{option().detail}</small>}</span>
      {option().suffix?.()}
    </Combobox.ItemLabel>
    <Combobox.ItemIndicator><Icon name="check" /></Combobox.ItemIndicator>
  </Combobox.Item>;
}

function VirtualPickerOptions(props: { label: string }) {
  const context = useComboboxContext();
  const state = context.listState();
  const rows = createMemo(() => [...state.collection()]);
  const focused = createMemo(() => {
    const key = state.selectionManager().focusedKey();
    return key ? state.collection().getItem(key)?.index : undefined;
  });
  let list!: HTMLUListElement;
  const virtual = createVirtualizer<HTMLUListElement, HTMLLIElement>({
    get count() { return rows().length; },
    getScrollElement: () => list,
    estimateSize: () => 32, overscan: 5,
    get getItemKey() {
      const items = rows();
      return (index: number) => items[index].key;
    },
    // The active descendant must stay mounted even after a pointer scroll.
    get rangeExtractor() {
      const index = focused();
      return (range: Parameters<typeof defaultRangeExtractor>[0]) => {
        const indices = defaultRangeExtractor(range);
        if (index !== undefined && index < indices[0]) indices.unshift(index);
        if (index !== undefined && index > indices[indices.length - 1]) indices.push(index);
        return indices;
      };
    },
  });
  createEffect(on([rows, focused], ([items, index], previous) => {
    if (index !== undefined) virtual.scrollToIndex(index, { align: "auto" });
    else if (items !== previous?.[0]) list.scrollTop = 0;
  }));
  return <>
    <Combobox.Listbox<Choice> class="select-control-options virtual-options" aria-label={props.label}
      ref={element => { list = element; stabilizeMenuPointer(element); }}
      onMouseDown={keepSearchFocus}>
      {() => <Show when={rows().length}>
        <li role="presentation" style={{ height: `${virtual.getTotalSize()}px` }} />
        <For each={virtual.getVirtualItems()}>{row =>
          <Show when={rows()[row.index]} keyed>{item =>
            <SearchItem item={item} virtual={row} measure={virtual.measureElement} />
          }</Show>
        }</For>
      </Show>}
    </Combobox.Listbox>
    <Show when={!rows().length}><span class="select-control-empty" role="status">No matches</span></Show>
  </>;
}

function PickerItem(props: ComboboxRootItemComponentProps<Choice>) {
  const context = useComboboxContext();
  const heading = () => {
    const { rawValue, prevKey } = props.item;
    if (!rawValue.group || prevKey && context.listState().collection().getItem(prevKey)?.rawValue.group === rawValue.group) return;
    return rawValue.group;
  };
  return <>
    <Show when={heading()}>{label => <li role="presentation" class="picker-group">{label()}</li>}</Show>
    <SearchItem item={props.item} />
  </>;
}

export function PickerPopover(props: {
  id?: string; label: string; description?: string; disabled?: boolean; class: string; trigger: JSX.Element;
  contentLabel?: string; contentClass?: string; placement?: "bottom-start" | "bottom-end"; arrowClass?: string;
  open?: boolean; onOpenChange?: (open: boolean) => void;
  children(close: () => void): JSX.Element;
}) {
  function Content() {
    const popup = usePopoverContext();
    createEffect(() => { if (props.disabled) popup.close(); });
    return <Show when={popup.isOpen()}><Popover.Portal mount={popupMount(popup.triggerRef())}>
      <Popover.Content class={props.contentClass ?? "select-control-content picker-popup"}
        aria-label={props.contentLabel ?? props.label} data-kb-top-layer=""
        onOpenAutoFocus={event => {
          if (!(event.target instanceof HTMLElement)) return;
          event.preventDefault();
          event.target.focus({ preventScroll: true });
        }}>
        <Show when={props.arrowClass}><Popover.Arrow class={props.arrowClass} /></Show>
        {props.children(popup.close)}
      </Popover.Content>
    </Popover.Portal></Show>;
  }
  return <Popover open={props.open} onOpenChange={props.onOpenChange} modal={false} preventScroll={false}
    placement={props.placement ?? "bottom-start"} gutter={props.arrowClass ? 8 : 4} fitViewport overflowPadding={8}>
    <PopoverTrigger id={props.id} class={props.class} aria-label={props.label} aria-description={props.description} disabled={props.disabled}>
      {props.trigger}
    </PopoverTrigger>
    <Content />
  </Popover>;
}

interface PickerListProps {
  label: string; options: Choice[]; value?: string; clearable?: boolean;
  searchPlaceholder?: string;
  autoFocus?: boolean;
  back?(): void;
  onChange(value: string | undefined): void;
}

export function PickerList(props: PickerListProps) {
  let input!: HTMLInputElement;
  onMount(() => {
    if (props.autoFocus !== false && shouldFocusMenuInput()) input.focus({ preventScroll: true });
  });
  const matches = createSearchFilter();
  const selected = createMemo(() => selectedChoice(props));
  // Kobalte gives sections the same empty key. Keep options uniquely keyed and
  // show each heading with its first visible option, including after filtering.
  const options = createMemo(() => {
    if (!props.options.some(option => option.group)) {
      return props.clearable && props.value ? [{ value: "", label: "None" }, ...props.options] : props.options;
    }
    const groups = new Map<string, Choice[]>();
    if (props.clearable && props.value) groups.set("", [{ value: "", label: "None" }]);
    for (const option of props.options) {
      const name = option.group ?? "";
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name)!.push(option);
    }
    return [...groups.values()].flat();
  });
  const virtual = createMemo(() => options().length > 64 && !options().some(option => option.group));
  function Input() {
    const context = useComboboxContext();
    const active = () => {
      if (!virtual()) return context.activeDescendant();
      const state = context.listState(), key = state.selectionManager().focusedKey();
      const item = key && state.collection().getItem(key);
      return item ? context.generateId(`option-${item.index}`) : undefined;
    };
    return <Combobox.Input ref={input} aria-label={props.label} placeholder={props.searchPlaceholder ?? `${props.label}…`} autocomplete="off"
      aria-activedescendant={active()} />;
  }
  return <Combobox<Choice> open allowsEmptyCollection virtualized={virtual()}
    options={options()} optionValue={optionKey} optionTextValue="label"
    optionLabel={() => ""} optionDisabled="disabled" defaultFilter={matches} allowDuplicateSelectionEvents disallowEmptySelection
    value={selected()}
    onChange={o => {
      preventTouchRefocus(input);
      if (o && !o.disabled) props.onChange(o.value || undefined);
    }}
    modal={false} preventScroll={false} itemComponent={PickerItem}>
    <Combobox.Control class="picker-search">
      <Show when={props.back} fallback={<Icon name="search" />}>
        <button type="button" aria-label="Back" onClick={props.back}><Icon name="back" /></button>
      </Show>
      <Input />
    </Combobox.Control>
    <Show when={virtual()} fallback={<SearchOptions label={props.label} />}>
      <VirtualPickerOptions label={props.label} />
    </Show>
  </Combobox>;
}

export function Picker(props: PickerListProps & {
  id?: string; search: string; placeholder?: string; description?: string; disabled?: boolean; icon?: string;
  open?: boolean; onOpenChange?: (open: boolean) => void;
}) {
  const selected = createMemo(() => selectedChoice(props));
  return <PickerPopover id={props.id} label={props.label} disabled={props.disabled} class="select-control-trigger picker-trigger"
    description={props.description} open={props.open} onOpenChange={props.onOpenChange}
    trigger={<>
      {selected()?.icon?.() ?? (props.icon && <Icon name={props.icon} />)}
      <span>{selected()?.label ?? props.placeholder ?? props.label}</span>
    </>}>
    {close => <PickerList {...props} label={props.search} onChange={value => {
      close();
      if (value !== props.value) props.onChange(value);
    }} />}
  </PickerPopover>;
}
function InlineSearchOptions(props: { label: string }) {
  const context = useComboboxContext();
  createEffect(() => {
    if (!context.isOpen()) return;
    const dismiss = (event: MouseEvent) => {
      if (!(event.target instanceof Node) || context.controlRef()?.contains(event.target) || context.contentRef()?.contains(event.target)) return;
      context.close();
      context.resetInputValue(context.listState().selectionManager().selectedKeys());
    };
    // Dismiss on click, not pointerdown: collapsing the list can move the intended target.
    document.addEventListener("click", dismiss, true);
    onCleanup(() => document.removeEventListener("click", dismiss, true));
  });
  return <Show when={context.isOpen()}><div class="select-inline-options" ref={context.setContentRef}>
    <SearchOptions label={props.label} />
  </div></Show>;
}
function InlineSearchTrigger(props: { label: string; disabled?: boolean }) {
  const context = useComboboxContext();
  // Opening on press-down could move an in-flow option under the same release.
  return <button type="button" tabIndex={-1} disabled={props.disabled} aria-label={props.label} aria-haspopup="listbox" aria-expanded={context.isOpen()}
    aria-controls={context.isOpen() ? context.listboxId() : undefined} onClick={() => {
      if (shouldFocusMenuInput()) context.inputRef()?.focus({ preventScroll: true });
      context.toggle(false, "manual");
    }}><Icon name="chevron" /></button>;
}
export function SearchSelectControl(props: Pick<SelectControlProps, "id" | "label" | "options" | "value" | "placeholder" | "disabled" | "sameWidth"> & {
  inline?: boolean;
  freeText?: {
    icon: string; class: string; maxLength: number; invalid?: boolean;
    input(value: string): void; commit(): void; blur?(): void;
  };
  triggerMode?: ComboboxTriggerMode;
  onChange(value: string): void;
  onSearchStart?(): void;
}) {
  let input!: HTMLInputElement;
  const matches = createSearchFilter();
  const [openMode, setOpenMode] = createSignal<ComboboxTriggerMode>();
  const [focused, setFocused] = createSignal(false);
  const selected = createMemo(() => selectedChoice(props));
  // Kobalte builds and filters the collection even while closed. Only the input label is needed then.
  const options = createMemo(() => {
    if (openMode() || focused()) return props.options;
    if (props.freeText) return [];
    const current = selected();
    return current ? [current] : [];
  });
  function TextInput() {
    const context = useComboboxContext();
    const field = props.freeText!;
    createEffect(() => context.setInputValue(props.value ?? ""));
    return <Combobox.Control as="label" class={field.class}>
      <Icon name={field.icon} />
      <Combobox.Input id={props.id} ref={input} class="inline-text" aria-label={props.label} autocomplete="off"
        maxLength={field.maxLength} aria-invalid={field.invalid} onFocus={() => setFocused(true)}
        onInput={e => field.input(e.currentTarget.value)}
        onBlur={() => { setFocused(false); field.blur?.(); }}
        onKeyDown={e => {
          if (e.isComposing) return;
          if (e.key === "Escape" && context.isOpen()) e.stopPropagation();
          if (e.key === "Enter" && !context.activeDescendant()) {
            e.preventDefault();
            context.close();
            field.commit();
          }
        }} />
    </Combobox.Control>;
  }
  return <Combobox<Choice> class={props.freeText ? "select-free-text" : "select-control"} open={!!openMode()} options={options()} optionValue={optionKey} optionTextValue="label"
    optionLabel="label" optionDisabled="disabled" value={props.freeText ? null : selected()}
    onChange={o => {
      preventTouchRefocus(input);
      if (o && !o.disabled && (props.freeText || o.value !== props.value)) props.onChange(o.value);
    }}
    onOpenChange={(open, trigger) => {
      // Clearing a previously committed selection must not erase the query that opened the list.
      setOpenMode(open ? trigger ?? "manual" : undefined);
      if (open) props.onSearchStart?.();
    }} noResetInputOnBlur={!!props.freeText || Boolean(props.onSearchStart) && openMode() === "input"}
    placeholder={props.placeholder ?? "Search…"} disabled={props.disabled} triggerMode={props.triggerMode ?? "input"} allowsEmptyCollection={!props.freeText}
    modal={false} preventScroll={false} sameWidth={props.sameWidth ?? true} gutter={4} fitViewport overflowPadding={8}
    defaultFilter={props.freeText ? () => true : matches} itemComponent={SearchItem}>
    {props.freeText ? <TextInput /> : <Combobox.Control class="select-search-control">
      <Combobox.Input id={props.id} ref={input} aria-label={props.label} onFocus={e => e.currentTarget.select()}
        onKeyDown={e => { if (props.inline && e.key === "Escape" && e.currentTarget.ariaExpanded === "true") e.stopPropagation(); }} />
      <Show when={props.inline} fallback={
        <Combobox.Trigger aria-label={`Show ${props.label.toLowerCase()} options`} onClick={() => preventTouchRefocus(input)}>
          <Icon name="chevron" />
        </Combobox.Trigger>
      }>
        <InlineSearchTrigger label={`Show ${props.label.toLowerCase()} options`} disabled={props.disabled} />
      </Show>
    </Combobox.Control>}
    <Show when={props.inline} fallback={<Combobox.Portal mount={popupMount(input)}><Combobox.Content class="select-control-content" classList={{ "picker-popup": !!props.freeText }} data-kb-top-layer=""
      onCloseAutoFocus={event => { if (!shouldFocusMenuInput()) event.preventDefault(); }}>
      <SearchOptions label={props.label} />
    </Combobox.Content></Combobox.Portal>}><InlineSearchOptions label={props.label} /></Show>
  </Combobox>;
}
