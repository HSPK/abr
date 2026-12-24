import { children, Show, type JSX } from "solid-js";
import { Button } from "@kobalte/core/button";
import { Dialog } from "@kobalte/core/dialog";
import { createFocusScope } from "@kobalte/core/primitives/create-focus-scope";
import { createHideOutside } from "@kobalte/core/primitives/create-hide-outside";
import { view, closeDialog, openDialog } from "../app/state.ts";
import { Icon } from "./icon.tsx";

// Keep the panel and any embedded terminal mounted when it becomes a full page.
export function ModalLayer(props: { panel: () => HTMLElement; close(): void }) {
  let pressed = false;
  createFocusScope({
    trapFocus: true,
    onMountAutoFocus: event => {
      event.preventDefault();
      const panel = props.panel();
      if (!panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    },
    onUnmountAutoFocus: event => event.preventDefault(),
  }, props.panel);
  createHideOutside({ targets: () => [props.panel()] });
  return <div class="dialog-backdrop" aria-hidden="true"
    onPointerDown={event => { pressed = event.button === 0; }}
    onClick={() => { if (pressed) props.close(); pressed = false; }} />;
}

export type DialogActionsProps = {
  class?: string;
  secondaryId?: string;
  secondaryLabel?: string;
  secondaryHidden?: boolean;
  onSecondary: () => void;
  primaryLabel: string;
  primaryAriaLabel?: string;
  primaryDisabled?: boolean;
} & (
  | { primaryType: "submit"; onPrimary?: never }
  | { primaryType?: "button"; onPrimary(): void }
);

export function DialogActions(props: DialogActionsProps) {
  return <div class={props.class ?? "dialog-actions"}>
    <Button class="button secondary" type="button" id={props.secondaryId} hidden={props.secondaryHidden}
      onClick={() => props.onSecondary()}>{props.secondaryLabel ?? "Cancel"}</Button>
    <Button class="button primary" type={props.primaryType ?? "button"} aria-label={props.primaryAriaLabel}
      disabled={props.primaryDisabled} onClick={props.onPrimary}>{props.primaryLabel}</Button>
  </div>;
}

export interface ModalProps {
  id: string;
  title: string;
  class?: string;
  titleId?: string;
  closeId?: string;
  closeLabel?: string;
  hideCloseButton?: boolean;
  onRequestClose?: () => void;
  initialFocus?: string;
  toolCallId?: string;
  agentId?: string;
  beforeTitle?: JSX.Element;
  actions?: JSX.Element;
  header?: JSX.Element;
  children?: JSX.Element;
}
export function Modal(props: ModalProps) {
  let opener: HTMLElement | null = null;
  let backdropPressed = false;
  const header = children(() => props.header);
  const titleId = () => props.titleId ?? `${props.id}-title`;
  const requestClose = () => props.onRequestClose ? props.onRequestClose() : closeDialog(props.id);
  return <Dialog open={view.dialogs[props.id] === true} preventScroll={false}
    onOpenChange={open => open ? openDialog(props.id) : requestClose()}>
    <Dialog.Portal>
      <Dialog.Overlay class="dialog-backdrop"
        onPointerDown={event => { backdropPressed = event.target === event.currentTarget; }}
        onPointerCancel={() => { backdropPressed = false; }}
        onClick={event => {
          const dismiss = backdropPressed && event.target === event.currentTarget;
          backdropPressed = false;
          if (dismiss) requestClose();
        }} />
      <Dialog.Content as="section" id={props.id} aria-labelledby={titleId()}
        class={`modal ${props.class ?? ""}`}
        data-tool-call-id={props.toolCallId} data-agent-id={props.agentId}
        onPointerDownOutside={event => {
          // The overlay click must be the only close request when dismissal can be vetoed.
          if (props.onRequestClose) event.preventDefault();
        }}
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
          {props.beforeTitle}
          <Dialog.Title id={titleId()} as="h2" class={header() ? "visually-hidden" : undefined}>{props.title}</Dialog.Title>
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
