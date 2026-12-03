import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import { ContextMenu } from "@kobalte/core/context-menu";
import { useMenuContext } from "@kobalte/core/menu";
import { createVirtualizer } from "@tanstack/solid-virtual";
import { Icon, LoadingPlaceholder } from "../../components/index.ts";
import type { FileWorkspace, TreeRow } from "./file-workspace.ts";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";

function FolderMenuLifecycle(props: { root: string; register(close: () => void): void }) {
  const menu = useMenuContext();
  props.register(menu.close);
  createEffect(on(() => props.root, () => menu.close()));
  return null;
}
export function FileTree(props: { model: FileWorkspace; openFile(path: string, preview: boolean): void; pinFile?(path: string): void; setRoot(path: string): void; status?(path: string): string | undefined }) {
  let scroll!: HTMLDivElement;
  const rows = props.model.rows;
  const rootBranch = () => props.model.branches().get(props.model.root());
  const [selectedId, setSelectedId] = createSignal<string>();
  const [menuTarget, setMenuTarget] = createSignal<{ path: string; root: string }>();
  let closeMenu = () => {};
  createEffect(() => {
    props.model.root();
    closeMenu();
    setMenuTarget(undefined);
    if (scroll) scroll.scrollTop = 0;
  });
  function prepareMenu(event: MouseEvent | PointerEvent) {
    event.stopPropagation();
    const node = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-path]") : null;
    const row = rows().find(item => item.id === node?.id);
    setMenuTarget(row?.kind === "directory" ? { path: row.path, root: props.model.root() } : undefined);
  }
  const virtual = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() { return rows().length; }, getScrollElement: () => scroll,
    estimateSize: () => 28, overscan: 10, getItemKey: index => rows()[index]!.id,
  });
  const visibleRows = createMemo(() => new Map(virtual.getVirtualItems().flatMap(item => {
    const row = rows()[item.index];
    return row ? [[row.id, { row, start: item.start }] as const] : [];
  })));
  const current = createMemo(() => rows().find(row => row.id === selectedId() && row.path === props.model.activePath())
    ?? rows().find(row => row.path === props.model.activePath() && row.kind !== "more"));
  function activate(row: TreeRow, preview = false) {
    setSelectedId(row.id);
    props.model.setActivePath(row.path);
    if (row.kind === "directory" || row.kind === "more") props.model.toggle(row);
    else if (row.kind !== "other") props.openFile(row.path, preview);
    scroll.focus({ preventScroll: true });
  }
  function move(index: number) {
    const row = rows()[Math.max(0, Math.min(rows().length - 1, index))];
    if (!row) return;
    setSelectedId(row.id); props.model.setActivePath(row.path); virtual.scrollToIndex(rows().indexOf(row), { align: "auto" });
  }
  function keyboard(event: KeyboardEvent) {
    const list = rows(), index = Math.max(0, list.findIndex(row => row.id === current()?.id)), row = list[index];
    if (!row) return;
    if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) {
      event.preventDefault(); event.stopPropagation();
      const element = document.getElementById(row.id);
      if (element && row.kind === "directory") {
        const rect = element.getBoundingClientRect();
        element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: rect.left + 20, clientY: rect.top + 14 }));
      }
      return;
    }
    if (event.key === "ArrowDown") move(index + 1);
    else if (event.key === "ArrowUp") move(index - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(list.length - 1);
    else if (event.key === "ArrowRight" && row.kind === "directory") {
      if (!props.model.expanded().has(row.path)) props.model.toggle(row); else move(index + 1);
    } else if (event.key === "ArrowLeft") {
      if (row.kind === "directory" && props.model.expanded().has(row.path)) props.model.toggle(row);
      else if (row.parent) move(list.findIndex(item => item.path === row.parent && item.kind !== "more"));
    } else if (event.key === "Enter" || event.key === " ") activate(row);
    else return;
    event.preventDefault();
  }
  return <div class="file-tree-host">
    <ContextMenu modal={false}>
    <FolderMenuLifecycle root={props.model.root()} register={close => { closeMenu = close; }} />
    <ContextMenu.Trigger as="div" ref={scroll} class="file-tree-scroll" role="tree" aria-label="Files" tabIndex="0"
    disabled={!menuTarget()} onContextMenu={prepareMenu} onPointerDown={event => {
      if (!event.target || !(event.target instanceof Element) || !event.target.closest("[data-path]")) {
        closeMenu(); setMenuTarget(undefined);
      } else if (event.pointerType !== "mouse") prepareMenu(event);
    }}
    aria-activedescendant={current()?.id} aria-busy={rootBranch()?.busy || props.model.changingRoot()} onKeyDown={keyboard}>
    <Show when={rootBranch()?.error}>{error => <div class="file-tree-error" role="alert">{error()}</div>}</Show>
    <div class="file-tree-extent" role="presentation" style={{ height: `${virtual.getTotalSize()}px` }}>
      <For each={[...visibleRows().keys()]}>{key => {
        const row = () => visibleRows().get(key)!.row;
        const branch = () => props.model.branches().get(row().path);
        return <div id={row().id} class="file-tree-row" role="treeitem" tabIndex="-1" data-path={row().path}
          aria-level={row().depth + 1} aria-selected={current()?.id === row().id}
          aria-expanded={row().kind === "directory" ? props.model.expanded().has(row().path) : undefined}
          aria-busy={branch()?.busy} aria-description={row().path}
          style={{ transform: `translateY(${visibleRows().get(key)!.start}px)`, "padding-left": `${6 + row().depth * 14}px` }}
          onClick={event => { if (event.detail <= 1) activate(row(), true); }}
          onDblClick={() => { const item = row(); if (item.kind === "file" || item.kind === "link") props.pinFile?.(item.path); }}>
          <span class="file-tree-chevron" data-open={props.model.expanded().has(row().path)}>
            <Show when={row().kind === "directory"}><Icon name="chevron" /></Show>
          </span>
          <Icon name={row().kind === "directory" ? "folder" : row().kind === "more" ? "more" : "file"} />
          <span class="file-tree-name">{row().name}</span>
          <Show when={props.status?.(row().path)}>{status => <span class="file-tree-status" data-git-status={status()}>{status()}</span>}</Show>
          <Show when={branch()?.busy && !branch()?.data}><span class="file-tree-loading" aria-label="Loading" /></Show>
          <Show when={branch()?.error}><span class="file-tree-warning" title={branch()?.error}>!</span></Show>
        </div>;
      }}</For>
    </div>
  </ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Content ref={stabilizeMenuPointer} class="context-menu" aria-label="Folder actions"
      onCloseAutoFocus={event => { event.preventDefault(); if (scroll.isConnected) scroll.focus({ preventScroll: true }); }}>
      <ContextMenu.Item class="context-item" onSelect={() => {
        const target = menuTarget();
        if (target?.root === props.model.root() && rows().some(row => row.path === target.path && row.kind === "directory")) props.setRoot(target.path);
      }}><Icon name="folder" />Set as top-level folder</ContextMenu.Item>
    </ContextMenu.Content></ContextMenu.Portal>
  </ContextMenu>
    <Show when={!rootBranch()?.data && rootBranch()?.busy}><LoadingPlaceholder variant="overlay" label="Loading files" /></Show>
  </div>;
}
