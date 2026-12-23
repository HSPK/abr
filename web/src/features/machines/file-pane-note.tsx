import { Show, type JSX } from "solid-js";
import type { FileWorkspace } from "./file-workspace.ts";

export function FilePaneNote(props: { role?: "status" | "alert"; class?: string; children: JSX.Element }) {
  return <p class={props.class ? `file-pane-note ${props.class}` : "file-pane-note"} role={props.role}>{props.children}</p>;
}

export function FileTreeError(props: { centered: boolean; children: JSX.Element }) {
  return <div class="file-tree-error" classList={{ "file-sidebar-centered": props.centered }} role="alert">{props.children}</div>;
}

export function createFileError(model: FileWorkspace, sidebarVisible: () => boolean) {
  const centered = () => model.missingFolder() && sidebarVisible();
  return {
    inline: <Show when={model.error() && !centered()}><FilePaneNote role="alert">{model.error()}</FilePaneNote></Show>,
    sidebar: <Show when={centered()}><FileTreeError centered>{model.error()}</FileTreeError></Show>,
  };
}
