import { ContextMenu } from "@kobalte/core/context-menu";
import { useMenuContext } from "@kobalte/core/menu";
import { For, Show, createEffect, createSignal, on, type JSX } from "solid-js";
import { Icon } from "../../components/index.ts";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { fileName, relativeFilePath } from "./file-model.ts";
import type { FileWorkspace } from "./file-workspace.ts";

function MenuLifecycle(props: { root: string; hasTarget: boolean }) {
  const menu = useMenuContext();
  createEffect(on(() => props.root, () => menu.close()));
  createEffect(() => { if (!props.hasTarget) menu.close(); });
  return null;
}

export function FileActionsMenu(props: {
  model: FileWorkspace; setRoot?(path: string): void; uploadTo?(path: string): void; createFolder?(path: string): void;
  surface: JSX.HTMLAttributes<HTMLDivElement>; children: JSX.Element;
  extraActions?: { label: string; disabled?(path: string): boolean; run(path: string): void }[];
  fallbackFocus?(): HTMLElement | null | undefined;
}) {
  const [target, setTarget] = createSignal<{ element: HTMLElement; root: string; path: string; folder: boolean; workspace?: boolean }>();
  const [open, setOpen] = createSignal(false);
  let skipFocusRestore = false;
  const canMutate = () => Boolean(props.model.capabilities().fileUploads);
  const prepare = (event: MouseEvent | PointerEvent) => {
    event.stopPropagation();
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-file-action]") : null;
    const path = element?.dataset.path, folder = element?.dataset.fileAction === "directory";
    if (element && path && !element.matches(":disabled")) {
      setTarget({ element, path, root: props.model.root(), folder });
      return;
    }
    const root = props.model.root();
    if (root && canMutate() && (props.createFolder || props.uploadTo) && event.currentTarget instanceof HTMLElement) {
      setTarget({ element: event.currentTarget, path: root, root, folder: true, workspace: true });
      return;
    }
    setTarget(undefined);
  };
  const relativePath = () => {
    const current = target();
    return current && !current.workspace && relativeFilePath(current.root, current.path);
  };
  function currentTarget() {
    const current = target();
    if (!current || current.root !== props.model.root() || !current.element.isConnected) return;
    if (current.workspace) return current;
    if (current.element.dataset.path !== current.path || current.element.matches(":disabled") ||
        current.element.dataset.fileAction !== (current.folder ? "directory" : "file")) return;
    return current;
  }
  function run(action: "root" | "new-folder" | "upload" | "download" | "copy-name" | "copy-path" | "copy-relative") {
    const current = currentTarget();
    if (!current) return;
    if (action === "root" && current.folder && !current.workspace) props.setRoot?.(current.path);
    if (action === "new-folder" && current.folder && canMutate()) { skipFocusRestore = true; props.createFolder?.(current.path); }
    if (action === "upload" && current.folder && canMutate()) props.uploadTo?.(current.path);
    if (action === "download" && !current.folder && props.model.capabilities().fileServing) void props.model.download(current.path);
    if (action === "copy-path" && !current.workspace) void props.model.copy(current.path, "Path copied");
    if (action === "copy-name" && !current.workspace) void props.model.copy(fileName(current.path), "Name copied");
    if (action === "copy-relative" && !current.workspace) {
      const path = relativePath();
      if (path) void props.model.copy(path, "Relative path copied");
    }
  }
  return <ContextMenu modal={false} fitViewport overflowPadding={8} overlap onOpenChange={setOpen}>
    <MenuLifecycle root={props.model.root()} hasTarget={Boolean(target())} />
    <ContextMenu.Trigger as="div" {...props.surface} disabled={!target()}
      onContextMenu={prepare} onPointerDown={event => {
        // The entire list is one menu trigger, so its rows aren't outside clicks to Kobalte.
        if (event.button === 0 && open()) setTarget(undefined);
        else if (event.pointerType !== "mouse") {
          if (event.target instanceof Element && event.target.closest("[data-file-action]")) prepare(event);
          else setTarget(undefined);
        } else if (event.button === 0 && (!(event.target instanceof Element) || !event.target.closest("[data-file-action]"))) {
          setTarget(undefined);
        }
      }}>
      {props.children}
    </ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Content ref={stabilizeMenuPointer} class="context-menu file-actions-menu" aria-label={props.extraActions ? "File tab actions" : target()?.folder ? "Folder actions" : "File actions"}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (skipFocusRestore) { skipFocusRestore = false; return; }
        const element = target()?.element;
        if (element?.isConnected) (element.closest<HTMLElement>('[role="tree"]') ?? element).focus({ preventScroll: true });
        else if (element) props.fallbackFocus?.()?.focus({ preventScroll: true });
      }}>
      <Show when={props.extraActions && !target()?.workspace}>{actions => <>
        <For each={props.extraActions!}>{action => <ContextMenu.Item class="context-item" disabled={action.disabled?.(target()?.path ?? "")}
          onSelect={() => { const current = currentTarget(); if (current && !action.disabled?.(current.path)) action.run(current.path); }}>
          {action.label}
        </ContextMenu.Item>}</For>
        <ContextMenu.Separator class="context-separator" />
      </>}</Show>
      <Show when={!target()?.workspace}>
        <ContextMenu.Item class="context-item" onSelect={() => run("copy-path")}><Icon name="copy" />Copy path</ContextMenu.Item>
        <Show when={relativePath()}>
          <ContextMenu.Item class="context-item" onSelect={() => run("copy-relative")}><Icon name="copy" />Copy relative path</ContextMenu.Item>
        </Show>
        <ContextMenu.Item class="context-item" onSelect={() => run("copy-name")}><Icon name="copy" />Copy name</ContextMenu.Item>
      </Show>
      <Show when={target()?.folder
        ? Boolean((!target()?.workspace && props.setRoot) || ((props.createFolder || props.uploadTo) && canMutate()))
        : props.model.capabilities().fileServing}>
        <Show when={!target()?.workspace}><ContextMenu.Separator class="context-separator" /></Show>
        <Show when={target()?.folder} fallback={<ContextMenu.Item class="context-item" onSelect={() => run("download")}><Icon name="download" />Download</ContextMenu.Item>}>
          <Show when={props.createFolder && canMutate()}>
            <ContextMenu.Item class="context-item" onSelect={() => run("new-folder")}><Icon name="folder" />New folder…</ContextMenu.Item>
          </Show>
          <Show when={props.uploadTo && canMutate()}>
            <ContextMenu.Item class="context-item" onSelect={() => run("upload")}><Icon name="upload" />Upload files…</ContextMenu.Item>
          </Show>
          <Show when={props.setRoot && !target()?.workspace}>
            <ContextMenu.Item class="context-item" onSelect={() => run("root")}><Icon name="folder" />Set as top-level folder</ContextMenu.Item>
          </Show>
        </Show>
      </Show>
    </ContextMenu.Content></ContextMenu.Portal>
  </ContextMenu>;
}
