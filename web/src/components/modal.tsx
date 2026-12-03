import { children, Show, type JSX } from "solid-js";
import { Dialog } from "@kobalte/core/dialog";
import { view, closeDialog, openDialog } from "../app/state.ts";
import { Icon } from "./icon.tsx";

export interface ModalProps {
  id: string;
  title: string;
  class?: string;
  titleId?: string;
  closeId?: string;
  closeLabel?: string;
  hideCloseButton?: boolean;
  initialFocus?: string;
  toolCallId?: string;
  agentId?: string;
  actions?: JSX.Element;
  header?: JSX.Element;
  children?: JSX.Element;
}
export function Modal(props: ModalProps) {
  let opener: HTMLElement | null = null;
  let backdropPressed = false;
  const header = children(() => props.header);
  return <Dialog open={view.dialogs[props.id] === true} preventScroll={false}
    onOpenChange={open => open ? openDialog(props.id) : closeDialog(props.id)}>
    <Dialog.Portal>
      <Dialog.Overlay class="dialog-backdrop"
        onPointerDown={event => { backdropPressed = event.target === event.currentTarget; }}
        onPointerCancel={() => { backdropPressed = false; }}
        onClick={event => {
          const dismiss = backdropPressed && event.target === event.currentTarget;
          backdropPressed = false;
          if (dismiss) closeDialog(props.id);
        }} />
      <Dialog.Content as="section" id={props.id}
        class={`modal ${props.class ?? ""}`}
        data-tool-call-id={props.toolCallId} data-agent-id={props.agentId}
        onOpenAutoFocus={event => {
          backdropPressed = false;
          opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          if (props.initialFocus) {
            event.preventDefault();
            document.getElementById(props.initialFocus)?.focus();
          }
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (Object.values(view.dialogs).some(Boolean)) return;
          const focused = document.activeElement;
          if (focused instanceof HTMLElement && focused !== document.body && focused !== opener && !focused.closest(".modal[data-closed]")) return;
          if (opener?.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
        }}>
        <div class="modal-heading">
          <Dialog.Title id={props.titleId} as="h2" class={header() ? "visually-hidden" : undefined}>{props.title}</Dialog.Title>
          {header()}
          {props.actions}
          <Show when={!props.hideCloseButton}>
            <Dialog.CloseButton id={props.closeId} class="button icon-button" aria-label={props.closeLabel ?? `Close ${props.title}`}>
              <Icon name="close" />
            </Dialog.CloseButton>
          </Show>
        </div>
        {props.children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog>;
}
