import type { JSX } from "solid-js";

type SearchInputProps = Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "type" | "autocomplete" | "spellcheck"> &
  ({ "aria-label": string } | { "aria-labelledby": string } | { id: string });

export function SearchInput(props: SearchInputProps) {
  return <input {...props} type="search" autocomplete="off" spellcheck={false} />;
}
