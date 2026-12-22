import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { createVirtualizer } from "@tanstack/solid-virtual";
import { Icon, LoadingPlaceholder } from "../../components/index.ts";
import type { FileWorkspace, TreeRow } from "./file-workspace.ts";
import { FileActionsMenu } from "./file-actions-menu.tsx";
import { FileIcon } from "./file-icon.tsx";

export function FileTree(props: { model: FileWorkspace; active: boolean; openFile(path: string): void; pinFile?(path: string): void; setRoot(path: string): void; uploadTo?(path: string): void; createFolder?(path: string): void; dropTarget?: string | undefined; status?(path: string): string | undefined }) {
  let scroll!: HTMLDivElement;
  const rows = props.model.rows;
  const rootBranch = () => props.model.branches().get(props.model.root());
  createEffect(on([() => props.active, () => props.model.capabilities().fileRevisions], ([active]) => {
    if (active) onCleanup(props.model.watchDirectories());
  }));
  const [selectedId, setSelectedId] = createSignal<string>();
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
  const visibleRows = createMemo(() => new Map(virtual.getVirtualItems().flatMap(item => {
    const row = rows()[item.index];
    return row ? [[row.id, { row, start: item.start }] as const] : [];
  })));
  const current = createMemo(() => rows().find(row => row.id === selectedId() && row.path === props.model.activePath())
    ?? rows().find(row => row.path === props.model.activePath() && row.kind !== "more"));
  function activate(row: TreeRow) {
    setSelectedId(row.id);
    props.model.setActivePath(row.path);
    if (row.kind === "directory" || row.kind === "more") props.model.toggle(row);
    else if (row.kind !== "other") props.openFile(row.path);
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
      if (!props.model.expanded().has(row.path)) props.model.toggle(row); else move(index + 1);
    } else if (event.key === "ArrowLeft") {
      if (row.kind === "directory" && props.model.expanded().has(row.path)) props.model.toggle(row);
      else if (row.parent) move(list.findIndex(item => item.path === row.parent && item.kind !== "more"));
    } else if (event.key === "Enter" || event.key === " ") activate(row);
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
    <Show when={rootBranch()?.error}>{error =>
      <div class="file-tree-error" classList={{ "file-sidebar-centered": !rows().length }} role="alert">{error()}</div>
    }</Show>
    <div class="file-tree-extent" role="presentation" style={{ height: `${virtual.getTotalSize()}px` }}>
      <For each={[...visibleRows().keys()]}>{key => {
        const row = createMemo(() => visibleRows().get(key)!.row);
        const branch = () => props.model.branches().get(row().path);
        return <div id={row().id} class="file-tree-row" role="treeitem" tabIndex="-1" data-path={row().path}
          data-file-action={row().kind === "directory" ? "directory" : ["file", "link"].includes(row().kind) ? "file" : undefined}
          data-drop-target={row().kind === "directory" && props.dropTarget === row().path ? "true" : undefined}
          aria-level={row().depth + 1} aria-selected={current()?.id === row().id}
          aria-expanded={row().kind === "directory" ? props.model.expanded().has(row().path) : undefined}
          aria-busy={branch()?.busy} aria-description={row().path}
          style={{ transform: `translateY(${visibleRows().get(key)!.start}px)`, "padding-left": `${6 + row().depth * 14}px` }}
          onClick={event => { if (event.detail <= 1) activate(row()); }}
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
