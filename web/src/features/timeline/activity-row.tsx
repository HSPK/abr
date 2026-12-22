import { Show, type JSX } from "solid-js";
import { Icon } from "../../components/index.ts";

export function ActivityMarker(props: { icon?: string; class?: string; children?: JSX.Element }) {
  return <span class={`activity-marker ${props.class ?? ""}`}>
    <Show when={props.icon} fallback={props.children}>{name => <Icon name={name()} />}</Show>
  </span>;
}

export function toolIcon(name?: string) {
  switch (name) {
    case "view": case "edit": case "create": case "apply_patch": return "file";
    case "bash": case "powershell": return "terminal";
    case "rg": case "glob": case "web_search": return "search";
    default: return "code";
  }
}
