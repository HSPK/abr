import { ContextMenu } from "@kobalte/core/context-menu";
import type { JSX } from "solid-js";
import { stabilizeMenuPointer } from "../shared/menu-pointer.ts";

export function ContextMenuSurface(props: {
  "aria-label": string;
  class?: string;
  onOpenAutoFocus?(event: Event): void;
  onCloseAutoFocus?(event: Event): void;
  children: JSX.Element;
}) {
  return <ContextMenu.Portal>
    <ContextMenu.Content ref={stabilizeMenuPointer} class={`context-menu${props.class ? ` ${props.class}` : ""}`}
      aria-label={props["aria-label"]} onOpenAutoFocus={props.onOpenAutoFocus} onCloseAutoFocus={props.onCloseAutoFocus}>
      {props.children}
    </ContextMenu.Content>
  </ContextMenu.Portal>;
}
