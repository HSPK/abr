import { For, Show, batch, createEffect, createMemo, createSelector, createSignal, on, onCleanup } from "solid-js";
import { createVirtualizer } from "@tanstack/solid-virtual";
import { Icon, LoadingPlaceholder } from "../../components/index.ts";
import { prepareRowDisclosure } from "../../components/disclosure.ts";
import type { FileWorkspace, TreeRow } from "./file-workspace.ts";
import { FileActionsMenu } from "./file-actions-menu.tsx";
import { FileIcon } from "./file-icon.tsx";
import { FileTreeError } from "./file-pane-note.tsx";

export function FileTree(props: { model: FileWorkspace; active: boolean; openFile(path: string): void; pinFile?(path: string): void; setRoot(path: string): void; uploadTo?(path: string): void; createFolder?(path: string): void; dropTarget?: string | undefined; status?(path: string): string | undefined }) {
  let scroll!: HTMLDivElement;
  let extent!: HTMLDivElement;
  const rows = props.model.rows;
  const rootBranch = () => props.model.branches().get(props.model.root());
  createEffect(on([() => props.active, () => props.model.capabilities().fileRevisions], ([active]) => {
    if (active) onCleanup(props.model.watchDirectories());
  }));
  const [selection, setSelection] = createSignal<{ id: string; index: number }>();
  createEffect(() => {
    props.model.root();
    if (scroll) scroll.scrollTop = 0;
  });
  const virtual = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() { return rows().length; },
    // A delayed scroll-end read from a hidden tree reports zero, even deep in the list.
    getScrollElement: () => props.active ? scroll : null,
    estimateSize: () => 28, overscan: 10, getItemKey: index => rows()[index]!.id,
  });
  const visibleRows = createMemo(() => {
    const list = rows(), visible = new Map<string, { row: TreeRow; index: number; start: number }>();
    for (const { index, start } of virtual.getVirtualItems()) {
      const row = list[index];
      if (row) visible.set(row.id, { row, index, start });
    }
    return visible;
  });
  const currentIndex = createMemo(() => {
    const list = rows(), selected = selection(), path = props.model.activePath();
    if (selected) {
      // Expansion or pagination can move the selected row since the last input.
      const row = list[selected.index];
      if (row && row.id === selected.id && row.path === path) return selected.index;
      const exact = list.findIndex(item => item.id === selected.id && item.path === path);
      if (exact >= 0) return exact;
    }
    return list.findIndex(row => row.path === path && row.kind !== "more");
  });
  const current = createMemo(() => rows()[currentIndex()]);
  const isSelected = createSelector(() => current()?.id);
  let pendingFold: { path: string; open: boolean; top: number; play: () => void } | undefined;
  function toggleDirectory(row: TreeRow) {
    const open = !props.model.expanded().has(row.path);
    const play = prepareRowDisclosure(extent, open);
    pendingFold = play && { path: row.path, open, top: scroll.scrollTop, play };
    props.model.toggle(row);
  }
  createEffect(on(rows, (next, previous) => {
    if (!pendingFold || !previous) return;
    const { path, open, top, play } = pendingFold;
    const branch = props.model.branches().get(path);
    if (open && !branch?.data && !branch?.error) return;
    pendingFold = undefined;
    if (props.active && scroll.scrollTop === top && next.length !== previous.length) queueMicrotask(play);
  }));
  function select(row: TreeRow, index: number) {
    batch(() => {
      setSelection({ id: row.id, index });
      props.model.setActivePath(row.path);
    });
  }
  function activate(row: TreeRow, index: number) {
    select(row, index);
    if (row.kind === "directory") toggleDirectory(row);
    else if (row.kind === "more") props.model.toggle(row);
    else if (row.kind !== "other") props.openFile(row.path);
    scroll.focus({ preventScroll: true });
  }
  function move(target: number) {
    const list = rows(), index = Math.max(0, Math.min(list.length - 1, target));
    const row = list[index];
    if (!row) return;
    select(row, index);
    virtual.scrollToIndex(index, { align: "auto" });
  }
  function keyboard(event: KeyboardEvent) {
    const list = rows(), index = Math.max(0, currentIndex()), row = list[index];
    if (!row) return;
    if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) {
      event.preventDefault(); event.stopPropagation();
      const element = document.getElementById(row.id);
      if (element?.dataset.fileAction) {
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
      if (!props.model.expanded().has(row.path)) toggleDirectory(row); else move(index + 1);
    } else if (event.key === "ArrowLeft") {
      if (row.kind === "directory" && props.model.expanded().has(row.path)) toggleDirectory(row);
      else if (row.parent) move(list.findIndex(item => item.path === row.parent && item.kind !== "more"));
    } else if (event.key === "Enter" || event.key === " ") activate(row, index);
    else return;
    event.preventDefault();
  }
  return <div class="file-tree-host">
    <FileActionsMenu model={props.model} setRoot={props.setRoot}
      {...(props.uploadTo ? { uploadTo: props.uploadTo } : {})}
      {...(props.createFolder ? { createFolder: props.createFolder } : {})} surface={{
      ref: element => { scroll = element; }, class: "file-tree-scroll", role: "tree", "aria-label": "Files", tabIndex: 0,
      get "aria-activedescendant"() { return current()?.id; }, get "aria-busy"() { return rootBranch()?.busy || props.model.changingRoot(); }, onKeyDown: keyboard,
    }}>
    <Show when={!props.model.missingFolder() && rootBranch()?.error}>{error =>
      <FileTreeError centered={!rows().length}>{error()}</FileTreeError>
    }</Show>
    <div ref={extent} class="file-tree-extent" role="presentation" style={{ height: `${virtual.getTotalSize()}px` }}>
      <For each={[...visibleRows().keys()]}>{key => {
        const visible = () => visibleRows().get(key)!;
        const row = createMemo(() => visible().row);
        const start = createMemo(() => visible().start);
        const branch = () => props.model.branches().get(row().path);
        return <div id={row().id} class="file-tree-row" role="treeitem" tabIndex="-1" data-path={row().path}
          data-file-action={row().kind === "directory" ? "directory" : ["file", "link"].includes(row().kind) ? "file" : undefined}
          data-drop-target={row().kind === "directory" && props.dropTarget === row().path ? "true" : undefined}
          aria-level={row().depth + 1} aria-selected={isSelected(key)}
          aria-expanded={row().kind === "directory" ? props.model.expanded().has(row().path) : undefined}
          aria-busy={branch()?.busy} aria-description={row().path}
          style={{ transform: `translateY(${start()}px)`, "padding-left": `${6 + row().depth * 14}px` }}
          onClick={event => { if (event.detail <= 1) activate(row(), visible().index); }}
          onDblClick={() => { const item = row(); if (item.kind === "file" || item.kind === "link") props.pinFile?.(item.path); }}>
          <Show when={row().kind === "directory"} fallback={
            <Show when={row().kind !== "more"} fallback={<Icon name="ellipsis" />}><FileIcon path={row().path} /></Show>
          }>
            <span class="file-tree-chevron" data-open={props.model.expanded().has(row().path)}><Icon name="chevron" /></span>
          </Show>
          <span class="file-tree-name">{row().name}</span>
          <Show when={row().kind !== "more" && props.status?.(row().path)}>{status => <span class="file-tree-status" data-git-status={status()}>{status()}</span>}</Show>
          <Show when={branch()?.busy && !branch()?.data}><span class="file-tree-loading" aria-label="Loading" /></Show>
          <Show when={branch()?.error}><span class="file-tree-warning" title={branch()?.error}>!</span></Show>
        </div>;
      }}</For>
    </div>
    </FileActionsMenu>
    <Show when={!rootBranch()?.data && rootBranch()?.busy}><LoadingPlaceholder variant="overlay" label="Loading files" /></Show>
  </div>;
}
