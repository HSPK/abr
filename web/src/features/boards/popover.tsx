import { Popover } from "@kobalte/core/popover";
import { Show, createSignal, type JSX } from "solid-js";
import { Icon } from "../../components/index.tsx";

export function BoardPopover(props: { label: string; icon: string; children: JSX.Element; active?: boolean; dismissOnAction?: boolean }) {
  const [open, setOpen] = createSignal(false);
  return <Popover open={open()} onOpenChange={setOpen} modal={false} preventScroll={false} placement="bottom-end" gutter={6}>
    <Popover.Trigger class="button icon-button board-options-trigger" aria-label={props.label} title={props.label} data-active={props.active}>
      <Icon name={props.icon} />
    </Popover.Trigger>
    <Popover.Portal><Popover.Content class={`board-options${props.dismissOnAction ? " board-card-menu" : ""}`} aria-label={props.label}
      onClick={event => {
        if (props.dismissOnAction && event.target instanceof Element && event.target.closest(".board-option-actions button:not(:disabled)")) setOpen(false);
      }}>
      <Show when={!props.dismissOnAction} fallback={<Popover.Title class="visually-hidden">{props.label}</Popover.Title>}>
        <div class="board-options-heading"><Popover.Title>{props.label}</Popover.Title>
          <Popover.CloseButton class="button icon-button" aria-label={`Close ${props.label}`}><Icon name="close" /></Popover.CloseButton></div>
      </Show>
      {props.children}
    </Popover.Content></Popover.Portal>
  </Popover>;
}
