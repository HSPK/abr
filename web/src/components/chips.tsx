import { Button } from "@kobalte/core/button";
import type { JSX } from "solid-js";
import { Icon } from "./icon.tsx";

export function ActiveFilterChips(props: {
  id?: string;
  label: string;
  hidden?: boolean;
  children: JSX.Element;
}) {
  return <div id={props.id} class="active-filters" role="group" aria-label={props.label} hidden={props.hidden}>
    {props.children}
  </div>;
}

type RemovableChipProps = {
  id?: string;
  label: string;
  disabled?: boolean;
  onRemove(): void;
  children: JSX.Element;
} & (
  | { variant: "filter"; returnFocusId: string }
  | { variant: "label"; returnFocusId?: never }
);

export function RemovableChip(props: RemovableChipProps) {
  return <Button type="button" id={props.id}
    class={props.variant === "filter" ? "button chip chip-hit-area active-filter-chip" : "project-inline chip"}
    aria-label={props.label} disabled={props.disabled} onClick={() => {
      const focusId = props.returnFocusId;
      props.onRemove();
      if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
    }}>
    {props.children}<Icon name="close" />
  </Button>;
}
