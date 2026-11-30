import { createEffect, createMemo, createSignal } from "solid-js";
import { Select } from "@kobalte/core/select";
import { Icon } from "./index.ts";
import { stabilizeMenuPointer } from "../shared/menu-pointer.ts";
import "./select-control.css";

interface Choice { value: string; label: string; disabled?: boolean }
interface Option { key: string; value: string | undefined; label: string; disabled?: boolean }
export interface SelectControlProps {
  id: string;
  label: string;
  options: Choice[];
  value: string | undefined;
  onChange: (value: string | undefined) => void;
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
  const options = createMemo<Option[]>(() => [
    ...(props.clearable ? [{ key: "unset", value: undefined, label: props.placeholder ?? "Choose…" }] : []),
    ...props.options.map(option => ({ ...option, key: `option:${encodeURIComponent(option.value)}` })),
  ]);
  const selected = () => props.value === undefined ? null : options().find(option => option.value === props.value) ?? null;
  createEffect(() => { if (props.disabled) setOpen(false); });
  return <Select<Option> class="select-control" options={options()} optionValue="key" optionTextValue="label" optionDisabled="disabled"
    value={selected()} onChange={option => {
      // Reconciliation can repeat or remove the current option; clearing uses the unset option.
      if (option && !option.disabled && option.value !== props.value) props.onChange(option.value);
    }}
    open={open()} onOpenChange={setOpen} disabled={props.disabled} required={props.required}
    validationState={props.invalid ? "invalid" : "valid"} disallowEmptySelection
    placeholder={props.placeholder ?? "Choose…"} modal={false} preventScroll={false}
    placement="bottom-start" gutter={6} sameWidth={props.sameWidth ?? true}
    itemComponent={item => <Select.Item item={item.item} class="select-control-option" data-value={item.item.rawValue.value}>
      <Select.ItemLabel>{item.item.rawValue.label}</Select.ItemLabel>
      <Select.ItemIndicator><Icon name="check" /></Select.ItemIndicator>
    </Select.Item>}>
    <Select.Trigger id={props.id} class="select-control-trigger" aria-label={props.label} data-value={props.value}
      aria-describedby={props.describedBy} aria-invalid={Boolean(props.invalid)}>
      <Select.Value<Option>>{state => state.selectedOption().label}</Select.Value>
      <Select.Icon><Icon name="chevron" /></Select.Icon>
    </Select.Trigger>
    <Select.Portal><Select.Content class={`select-control-content ${props.contentClass ?? ""}`} data-kb-top-layer="" data-popup-owner={props.popupOwner}>
      <Select.Listbox ref={stabilizeMenuPointer} class="select-control-options" aria-label={props.label} />
    </Select.Content></Select.Portal>
  </Select>;
}
