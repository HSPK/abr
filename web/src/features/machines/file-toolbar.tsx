import type { JSX } from "solid-js";
import type { FileWorkspace } from "./file-workspace.ts";

export function FileToolbar(props: {
  model: FileWorkspace;
  label: string;
  disabled?: boolean;
  changeFolder(path: string): void;
  children: JSX.Element;
  trailing?: JSX.Element;
}) {
  let input!: HTMLInputElement;
  const address = () => props.model.activePath() || props.model.root();
  return <form class="file-workspace-toolbar" onSubmit={event => {
    event.preventDefault();
    if (input.value === address()) input.blur();
    else props.changeFolder(input.value);
  }}>
    <div class="file-navigation-actions">{props.children}</div>
    <span class="file-address">
      <input ref={input} class="file-path-input" aria-label={props.label} value={address()} title={address()}
        autocomplete="off" spellcheck={false} maxLength={4096} disabled={props.disabled}
        onFocus={() => input.select()} onBlur={() => { input.value = address(); }}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.isComposing) return;
          event.preventDefault(); event.stopPropagation(); input.blur();
        }} />
      <span class="file-address-display" aria-hidden="true" dir="rtl"><bdi dir="ltr">{address()}</bdi></span>
    </span>
    {props.trailing}
  </form>;
}
