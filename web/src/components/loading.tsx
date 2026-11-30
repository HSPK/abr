import { Show } from "solid-js";
import "./loading.css";

export interface LoadingPlaceholderProps {
  label?: string;
  variant?: "sidebar" | "overlay" | "inline";
  class?: string;
  text?: string;
}

export function LoadingPlaceholder(props: LoadingPlaceholderProps) {
  const variant = () => props.variant ?? "inline";
  return (
    <div
      class={`list-loading ${props.class ?? ""}`.trim()}
      data-loading-variant={variant()}
      role="status"
      aria-label={props.text ? undefined : (props.label ?? "Loading")}
    >
      <Show when={props.text}>
        {value => <span class="visually-hidden">{value()}</span>}
      </Show>
    </div>
  );
}
