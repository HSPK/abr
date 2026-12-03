import { ContextMenu } from "@kobalte/core/context-menu";
import { useMenuContext } from "@kobalte/core/menu";
import { Show, createEffect, createSignal, on, type JSX } from "solid-js";
import { Icon } from "../../components/index.ts";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import type { FileWorkspace } from "./file-workspace.ts";

function MenuLifecycle(props: { root: string; hasTarget: boolean }) {
  const menu = useMenuContext();
  createEffect(on(() => props.root, () => menu.close()));
  createEffect(() => { if (!props.hasTarget) menu.close(); });
  return null;
}

export function FileActionsMenu(props: {
  model: FileWorkspace; setRoot?(path: string): void; surface: JSX.HTMLAttributes<HTMLDivElement>; children: JSX.Element;
}) {
  const [target, setTarget] = createSignal<{ element: HTMLElement; root: string; path: string; folder: boolean }>();
  const prepare = (event: MouseEvent | PointerEvent) => {
    event.stopPropagation();
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-file-action]") : null;
    const path = element?.dataset.path, folder = element?.dataset.fileAction === "directory";
    setTarget(element && path && !element.matches(":disabled") && (folder ? props.setRoot : props.model.capabilities().fileServing)
      ? { element, path, root: props.model.root(), folder } : undefined);
  };
  function run() {
    const current = target();
    if (!current || current.root !== props.model.root() || !current.element.isConnected ||
        current.element.dataset.path !== current.path || current.element.matches(":disabled") ||
        current.element.dataset.fileAction !== (current.folder ? "directory" : "file")) return;
    if (current.folder) props.setRoot?.(current.path);
    else void props.model.download(current.path);
  }
  return <ContextMenu modal={false}>
    <MenuLifecycle root={props.model.root()} hasTarget={Boolean(target())} />
    <ContextMenu.Trigger as="div" {...props.surface} disabled={!target()}
      onContextMenu={prepare} onPointerDown={event => {
        if (!(event.target instanceof Element) || !event.target.closest("[data-file-action]")) setTarget(undefined);
        else if (event.pointerType !== "mouse") prepare(event);
      }}>
      {props.children}
    </ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Content ref={stabilizeMenuPointer} class="context-menu" aria-label={target()?.folder ? "Folder actions" : "File actions"}
      onCloseAutoFocus={event => {
        event.preventDefault();
        const element = target()?.element;
        if (element?.isConnected) (element.closest<HTMLElement>('[role="tree"]') ?? element).focus({ preventScroll: true });
      }}>
      <Show when={target()?.folder} fallback={<ContextMenu.Item class="context-item" onSelect={run}><Icon name="download" />Download</ContextMenu.Item>}>
        <ContextMenu.Item class="context-item" onSelect={run}><Icon name="folder" />Set as top-level folder</ContextMenu.Item>
      </Show>
    </ContextMenu.Content></ContextMenu.Portal>
  </ContextMenu>;
}
