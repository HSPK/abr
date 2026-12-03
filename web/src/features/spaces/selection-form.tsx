import { Show } from "solid-js";
import { InlineForm } from "./forms.tsx";

export function SelectionForm(props: {
  type: "group" | "link"; busy: boolean; stale: boolean; context: string; error: string;
  submit(text: string): void; close(): void;
}) {
  const group = props.type === "group", title = group ? "Create frame" : "Create link";
  let input!: HTMLInputElement;
  return <InlineForm title={title} busy={props.busy} close={props.close}>
    <form class="space-form" onSubmit={event => {
      event.preventDefault();
      const value = input.value.trim();
      if (value && !props.busy && !props.stale) props.submit(value);
    }}>
      <Show when={props.context}><p>{props.context}</p></Show>
      <label>{group ? "Frame title" : "Relationship label"}
        <input ref={input} required maxLength={256} value={group ? "New frame" : "relates to"} onFocus={() => input.select()} />
      </label>
      <Show when={props.stale || props.error}><p class="space-warning" role="alert">{props.error || "Space changed. Cancel and review before continuing."}</p></Show>
      <footer><button class="button" type="button" disabled={props.busy} onClick={props.close}>Cancel</button>
        <button class="button space-primary" type="submit" disabled={props.busy || props.stale}>{title}</button></footer>
    </form>
  </InlineForm>;
}
