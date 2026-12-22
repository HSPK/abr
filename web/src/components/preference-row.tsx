import { Show, type JSX } from "solid-js";

export function PreferenceRow(props: {
  label: string; for?: string; description?: JSX.Element; children: JSX.Element;
  class?: string; busy?: boolean;
}) {
  return <div class={`preference-row${props.class ? ` ${props.class}` : ""}`} aria-busy={props.busy}>
    <div class="preference-copy">
      <Show when={props.for} fallback={<strong class="preference-label">{props.label}</strong>}>
        <label class="preference-label" for={props.for}>{props.label}</label>
      </Show>
      {props.description}
    </div>
    <div class="preference-control form-field">{props.children}</div>
  </div>;
}
