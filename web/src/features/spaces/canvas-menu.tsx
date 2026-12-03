import { For, createUniqueId, onCleanup, onMount } from "solid-js";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { useMenuContext } from "@kobalte/core/menu";
import { Icon } from "../../components/index.ts";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import type { Point } from "./geometry.ts";
import { kindIcon, kindLabel, type CreateSite, type NodeKind } from "./types.ts";

export interface CanvasMenuTarget {
  opener: HTMLElement; client?: Point; site?: CreateSite; revision: number; frame: string;
}

function FocusFirst() {
  const menu = useMenuContext();
  onMount(() => menu.open("first"));
  return null;
}

export function CanvasMenu(props: {
  target: CanvasMenuTarget; wallAvailable: boolean; dismiss(restore: boolean): void; choose(kind: NodeKind | "wall"): void;
}) {
  const id = createUniqueId(), { opener, client } = props.target;
  let restore = true;
  onMount(() => {
    opener.setAttribute("aria-controls", id);
    if (!client) opener.setAttribute("aria-expanded", "true");
    onCleanup(() => {
      if (opener.getAttribute("aria-controls") !== id) return;
      opener.removeAttribute("aria-controls");
      if (!client) opener.setAttribute("aria-expanded", "false");
    });
  });
  return <DropdownMenu modal={false} placement="bottom-start" fitViewport overlap overflowPadding={8}
    gutter={client ? 1 : 4} getAnchorRect={() => client ?? opener.getBoundingClientRect()}
    onOpenChange={open => { if (!open) props.dismiss(restore); }}>
    <FocusFirst />
    <DropdownMenu.Portal><DropdownMenu.Content ref={stabilizeMenuPointer} id={id} class="context-menu space-create-menu" aria-label="Create item"
      onOpenAutoFocus={e => e.preventDefault()} onCloseAutoFocus={e => e.preventDefault()}
      onInteractOutside={e => {
        const target = e.detail.originalEvent.target;
        if (!client && target instanceof Node && opener.contains(target)) e.preventDefault();
        else restore = false;
      }}
      onKeyDown={e => {
        if (e.key === "Tab") { e.preventDefault(); props.dismiss(true); }
      }}>
        <For each={["note", "work", "reference", "frame", "session"] as const}>{kind =>
          <DropdownMenu.Item class="context-item" closeOnSelect={false} onSelect={() => props.choose(kind)}>
            <Icon name={kindIcon[kind]} />{kindLabel[kind]}
          </DropdownMenu.Item>
        }</For>
        <DropdownMenu.Separator class="context-separator" />
        <DropdownMenu.Item class="context-item" disabled={!props.wallAvailable} closeOnSelect={false} onSelect={() => props.choose("wall")}>
          <Icon name="grid" />Session wall
        </DropdownMenu.Item>
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu>;
}
