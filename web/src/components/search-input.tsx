import { splitProps, type JSX } from "solid-js";

type SearchInputProps = Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "type" | "autocomplete" | "spellcheck" | "onKeyDown"> &
  { onKeyDown?: JSX.EventHandler<HTMLInputElement, KeyboardEvent> } &
  ({ "aria-label": string } | { "aria-labelledby": string } | { id: string });

export function SearchInput(props: SearchInputProps) {
  const [local, input] = splitProps(props, ["onKeyDown"]);
  return <input {...input} type="search" autocomplete="off" spellcheck={false} onKeyDown={event => {
    // Leave candidate selection to the IME, not the surrounding menu or dialog.
    if (event.isComposing || event.keyCode === 229) { event.stopPropagation(); return; }
    local.onKeyDown?.(event);
  }} />;
}
