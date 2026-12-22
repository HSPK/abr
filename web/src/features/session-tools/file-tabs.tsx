import { For, createEffect, createSelector, createSignal, on } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import type { SessionFileTab } from "./file-state.ts";
import type { FileWorkspace } from "../machines/file-workspace.ts";
import { FileActionsMenu } from "../machines/file-actions-menu.tsx";
import { fileName } from "../machines/file-model.ts";

export type CloseFileTabs = "one" | "others" | "right" | "all";

export function SessionFileTabs(props: {
  model: FileWorkspace;
  files: SessionFileTab[]; active: string; pin(path: string): void; select(file: SessionFileTab): void;
  close(path: string, scope?: CloseFileTabs): void; move(path: string, index: number): void;
}) {
  let strip!: HTMLDivElement;
  const isActive = createSelector(() => props.active);
  const [dragged, setDragged] = createSignal("");
  const [dropMark, setDropMark] = createSignal<{ path: string; side: "before" | "after" }>();
  const indexOf = (path: string) => props.files.findIndex(file => file.path === path);
  const activeTab = () => strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  const fallbackFocus = () => activeTab() ?? strip.closest(".session-files")?.querySelector<HTMLInputElement>(".file-path-input");
  const actions = [
    { label: "Keep tab open", disabled: (path: string) => !props.files[indexOf(path)]?.preview, run: (path: string) => props.pin(path) },
    { label: "Close tab", run: (path: string) => props.close(path) },
    { label: "Close other tabs", disabled: () => props.files.length < 2, run: (path: string) => props.close(path, "others") },
    { label: "Close tabs to the right", disabled: (path: string) => indexOf(path) >= props.files.length - 1, run: (path: string) => props.close(path, "right") },
    { label: "Close all tabs", run: (path: string) => props.close(path, "all") },
    { label: "Move tab left", disabled: (path: string) => indexOf(path) <= 0, run: (path: string) => props.move(path, indexOf(path) - 1) },
    { label: "Move tab right", disabled: (path: string) => indexOf(path) >= props.files.length - 1, run: (path: string) => props.move(path, indexOf(path) + 1) },
  ];
  createEffect(on(() => props.active, () => queueMicrotask(() => activeTab()?.closest(".session-file-tab")?.scrollIntoView({ block: "nearest", inline: "nearest" }))));
  const endDrag = () => { setDragged(""); setDropMark(undefined); };
  function placement(event: DragEvent & { currentTarget: HTMLElement }, path: string) {
    const from = indexOf(dragged()), to = indexOf(path);
    if (from < 0 || to < 0 || from === to) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const after = event.clientX >= rect.left + rect.width / 2;
    const index = to + Number(after) - Number(from < to);
    if (index !== from) return { index, side: after ? "after" as const : "before" as const };
  }
  function keyboard(event: KeyboardEvent) {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.getAttribute("role") !== "tab") return;
    const path = target.dataset.path ?? "", index = indexOf(path);
    if (index < 0) return;
    if (event.key === "Delete") {
      event.preventDefault(); props.close(path); queueMicrotask(() => fallbackFocus()?.focus({ preventScroll: true })); return;
    }
    if (event.altKey && event.shiftKey && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
      event.preventDefault();
      props.move(path, index + (event.key === "ArrowRight" ? 1 : -1));
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    const next = event.key === "ArrowRight" ? (index + 1) % props.files.length
      : event.key === "ArrowLeft" ? (index + props.files.length - 1) % props.files.length
        : event.key === "Home" ? 0 : event.key === "End" ? props.files.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    props.select(props.files[next]!);
    queueMicrotask(() => activeTab()?.focus({ preventScroll: true }));
  }
  return <FileActionsMenu model={props.model} extraActions={actions} fallbackFocus={fallbackFocus} surface={{ ref: element => { strip = element; }, class: "session-file-tabs", role: "tablist",
    "aria-label": "Open session files", get hidden() { return !props.files.length; }, onKeyDown: keyboard }}>
    <For each={props.files.map(file => file.path)}>{(path, index) => {
      const name = fileName(path);
      return <span class="session-file-tab" data-active={isActive(path)} data-preview={Boolean(props.files[index()]?.preview)}
        data-dragging={dragged() === path} data-drop={dropMark()?.path === path ? dropMark()?.side : undefined}
        onDragOver={event => {
          if (!dragged() || !event.dataTransfer) return;
          event.preventDefault(); event.dataTransfer.dropEffect = "move";
          const target = placement(event, path);
          const mark = dropMark();
          if (target && mark?.path === path && mark.side === target.side) return;
          setDropMark(target && { path, side: target.side });
        }}
        onDragLeave={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDropMark(undefined); }}
        onDrop={event => {
          if (!dragged()) return;
          event.preventDefault();
          const target = placement(event, path);
          if (target) props.move(dragged(), target.index);
          endDrag();
        }}>
        <Button class="session-file-tab-select" role="tab" data-path={path} data-file-action="file" aria-description={path}
          aria-controls="session-file-preview" aria-selected={isActive(path)} tabIndex={isActive(path) ? 0 : -1}
          aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight" draggable={props.files.length > 1}
          onDragStart={event => {
            if (!event.dataTransfer) return;
            event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("application/x-abr-file-tab", "move");
            setDragged(path);
          }} onDragEnd={endDrag}
          onClick={event => { if (event.detail <= 1) props.select(props.files[index()]!); }}
          onDblClick={() => props.pin(path)}><span>{name}</span></Button>
        <Button class="session-file-tab-close" aria-label={`Close ${name}`} tabIndex={-1} data-path={path} data-file-action="file"
          onClick={() => props.close(path)}><Icon name="close" /></Button>
      </span>;
    }}</For>
  </FileActionsMenu>;
}
