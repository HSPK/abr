import { Show, type JSX } from "solid-js";
import { Icon, type IconProps } from "./icon.tsx";
import "./empty-state.css";

export interface EmptyStateProps {
  id?: string;
  class?: string;
  layout?: "fill" | "inline" | "overlay";
  icon?: IconProps["name"];
  title?: JSX.Element;
  titleId?: string;
  message?: JSX.Element;
  messageId?: string;
  actions?: JSX.Element;
  role?: "status" | "alert";
  hidden?: boolean;
  loading?: boolean;
  children?: JSX.Element;
}

export function EmptyState(props: EmptyStateProps) {
  const layout = () => props.layout ?? "fill";
  return <div
    id={props.id}
    class={`empty-state empty-copy empty-state-${layout()}${props.class ? ` ${props.class}` : ""}`}
    role={props.role}
    hidden={props.hidden || props.loading}
  >
    <div class="empty-state-body">
      <Show when={props.icon}>{name => <span class="empty-state-icon" aria-hidden="true"><Icon name={name()} /></span>}</Show>
      <Show when={props.title !== undefined && props.title !== "" && props.title !== null}>
        <strong id={props.titleId} class="empty-state-title">{props.title}</strong>
      </Show>
      <Show when={props.message !== undefined && props.message !== "" && props.message !== null}>
        <p id={props.messageId} class="empty-state-message">{props.message}</p>
      </Show>
      {props.children}
      <Show when={props.actions}><div class="empty-state-actions">{props.actions}</div></Show>
    </div>
  </div>;
}
