import type { JSX } from "solid-js";

export function FilePaneNote(props: { role?: "status" | "alert"; class?: string; children: JSX.Element }) {
  return <p class={props.class ? `file-pane-note ${props.class}` : "file-pane-note"} role={props.role}>{props.children}</p>;
}
