import { For, createEffect, on } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import type { SessionFileTab } from "./file-state.ts";
import type { FileWorkspace } from "../machines/file-workspace.ts";
import { FileActionsMenu } from "../machines/file-actions-menu.tsx";

export function SessionFileTabs(props: {
  model: FileWorkspace;
  files: SessionFileTab[]; active: string; preview: string; pin(): void; select(file: SessionFileTab): void; close(path: string): void;
}) {
  let strip!: HTMLDivElement;
  const activeTab = () => strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  createEffect(on(() => props.active, () => queueMicrotask(() => activeTab()?.closest(".session-file-tab")?.scrollIntoView({ block: "nearest", inline: "nearest" }))));
  function keyboard(event: KeyboardEvent) {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.getAttribute("role") !== "tab") return;
    const index = props.files.findIndex(file => file.path === target.dataset.path);
    if (index < 0) return;
    if (event.key === "Delete") { event.preventDefault(); props.close(props.files[index]!.path); return; }
    const next = event.key === "ArrowRight" ? (index + 1) % props.files.length
      : event.key === "ArrowLeft" ? (index + props.files.length - 1) % props.files.length
        : event.key === "Home" ? 0 : event.key === "End" ? props.files.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    props.select(props.files[next]!);
    queueMicrotask(() => activeTab()?.focus({ preventScroll: true }));
  }
  return <FileActionsMenu model={props.model} surface={{ ref: element => { strip = element; }, class: "session-file-tabs", role: "tablist",
    "aria-label": "Open session files", get hidden() { return !props.files.length; }, onKeyDown: keyboard }}>
    <For each={props.files}>{file => {
      const name = () => file.path.split(/[\\/]/).at(-1) || file.path;
      return <span class="session-file-tab" data-active={props.active === file.path} data-preview={props.preview === file.path}>
        <Button class="session-file-tab-select" role="tab" data-path={file.path} data-file-action="file" aria-description={file.path}
          aria-controls="session-file-preview" aria-selected={props.active === file.path} tabIndex={props.active === file.path ? 0 : -1}
          onClick={event => { if (event.detail <= 1) props.select(file); }}
          onDblClick={() => { if (props.preview === file.path) props.pin(); }}><Icon name="file" /><span>{name()}</span></Button>
        <Button class="session-file-tab-close" aria-label={`Close ${name()}`} tabIndex={-1}
          onClick={() => props.close(file.path)}><Icon name="close" /></Button>
      </span>;
    }}</For>
  </FileActionsMenu>;
}
