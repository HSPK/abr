import { Show, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import { Select } from "@kobalte/core/select";
import { Combobox, useComboboxContext } from "@kobalte/core/combobox";
import { Icon } from "./index.ts";
import { stabilizeMenuPointer } from "../shared/menu-pointer.ts";
import "./select-control.css";

interface Choice { value: string; label: string; detail?: string; disabled?: boolean; icon?: () => JSX.Element }
// Kobalte interpolates collection keys into quoted attribute selectors.
const optionKey = (option: Choice) => `option:${encodeURIComponent(option.value)}`;
interface Option extends Omit<Choice, "value"> { key: string; value: string | undefined }

function popupMount(trigger: () => HTMLElement) {
  const [mount, setMount] = createSignal<HTMLElement>();
  onMount(() => setMount(trigger().closest<HTMLElement>('dialog, .modal[role="dialog"]') ?? undefined));
  return mount;
}

export interface SelectControlProps {
  id: string;
  label: string;
  options: Choice[];
  value: string | undefined;
  onChange: (value: string | undefined) => void;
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

export function SelectControl(props: SelectControlProps) {
  const [open, setOpen] = createSignal(false);
  let trigger!: HTMLButtonElement;
  let content: HTMLDivElement | undefined;
  const mount = popupMount(() => trigger);
  const options = createMemo<Option[]>(() => [
    ...(props.clearable ? [{ key: "unset", value: undefined, label: props.placeholder ?? "Choose…" }] : []),
    ...props.options.map(option => ({ ...option, key: optionKey(option) })),
  ]);
  const selected = () => props.value === undefined ? null : options().find(option => option.value === props.value) ?? null;
  createEffect(() => { if (props.disabled) setOpen(false); });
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
    itemComponent={item => <Select.Item item={item.item} class="select-control-option" data-value={item.item.rawValue.value}>
      <Select.ItemLabel classList={{ "select-icon-label": !!item.item.rawValue.icon }}>
        {item.item.rawValue.icon?.()}{item.item.rawValue.label}{item.item.rawValue.detail && <small>{item.item.rawValue.detail}</small>}
      </Select.ItemLabel>
      <Select.ItemIndicator><Icon name="check" /></Select.ItemIndicator>
    </Select.Item>}>
    <Select.Trigger ref={trigger} id={props.id} class="select-control-trigger" aria-label={props.label} data-value={props.value}
      aria-describedby={props.describedBy} aria-invalid={Boolean(props.invalid)}>
      <Select.Value<Option> classList={{ "select-icon-label": !!selected()?.icon }}>
        {state => <>{state.selectedOption()?.icon?.()}{state.selectedOption()?.label ?? props.placeholder ?? "Choose…"}</>}
      </Select.Value>
      <Select.Icon><Icon name="chevron" /></Select.Icon>
    </Select.Trigger>
    <Select.Portal mount={mount()}><Select.Content ref={content} class={`select-control-content ${props.contentClass ?? ""}`} data-kb-top-layer="" data-popup-owner={props.popupOwner}>
      <Select.Listbox ref={stabilizeMenuPointer} class="select-control-options" aria-label={props.label} />
    </Select.Content></Select.Portal>
  </Select>;
}

function SearchOptions(props: { label: string }) {
  return <>
    <Combobox.Listbox class="select-control-options" aria-label={props.label} ref={stabilizeMenuPointer}
      onMouseDown={(e: MouseEvent) => { if (e.button === 0 && e.target instanceof Element && e.target.closest('[role="option"]')) e.preventDefault(); }} />
    <span class="select-control-empty" role="status">No matches</span>
  </>;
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
      context.inputRef()?.focus({ preventScroll: true });
      context.toggle(false, "manual");
    }}><Icon name="chevron" /></button>;
}
export function SearchSelectControl(props: Pick<SelectControlProps, "id" | "label" | "options" | "value" | "placeholder" | "disabled"> & {
  inline?: boolean;
  onChange(value: string): void;
  onSearchStart?(): void;
}) {
  let input!: HTMLInputElement;
  const mount = popupMount(() => input);
  const [typing, setTyping] = createSignal(false);
  return <Combobox<Choice> class="select-control" options={props.options} optionValue={optionKey} optionTextValue="label"
    optionLabel="label" optionDisabled="disabled" value={props.options.find(o => o.value === props.value) ?? null}
    onChange={o => { if (o && !o.disabled && o.value !== props.value) props.onChange(o.value); }}
    onOpenChange={(open, trigger) => {
      // Clearing a previously committed selection must not erase the query that opened the list.
      setTyping(open && trigger === "input");
      if (open) props.onSearchStart?.();
    }} noResetInputOnBlur={Boolean(props.onSearchStart) && typing()}
    placeholder={props.placeholder ?? "Search…"} disabled={props.disabled} triggerMode="input" allowsEmptyCollection
    modal={false} preventScroll={false} sameWidth gutter={4} fitViewport overflowPadding={8}
    defaultFilter={(o, q) => `${o.label} ${o.detail ?? ""}`.toLowerCase().includes(q.trim().toLowerCase())}
    itemComponent={p => <Combobox.Item item={p.item} class="select-control-option" data-value={p.item.rawValue.value}>
      <Combobox.ItemLabel>{p.item.rawValue.label}{p.item.rawValue.detail && <small>{p.item.rawValue.detail}</small>}</Combobox.ItemLabel>
      <Combobox.ItemIndicator><Icon name="check" /></Combobox.ItemIndicator>
    </Combobox.Item>}>
    <Combobox.Control class="select-search-control">
      <Combobox.Input id={props.id} ref={input} aria-label={props.label} onFocus={e => e.currentTarget.select()}
        onKeyDown={e => { if (props.inline && e.key === "Escape" && e.currentTarget.ariaExpanded === "true") e.stopPropagation(); }} />
      <Show when={props.inline} fallback={<Combobox.Trigger aria-label={`Show ${props.label.toLowerCase()} options`}><Icon name="chevron" /></Combobox.Trigger>}>
        <InlineSearchTrigger label={`Show ${props.label.toLowerCase()} options`} disabled={props.disabled} />
      </Show>
    </Combobox.Control>
    <Show when={props.inline} fallback={<Combobox.Portal mount={mount()}><Combobox.Content class="select-control-content" data-kb-top-layer="">
      <SearchOptions label={props.label} />
    </Combobox.Content></Combobox.Portal>}><InlineSearchOptions label={props.label} /></Show>
  </Combobox>;
}
