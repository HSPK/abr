import { createEffect } from "solid-js";
import { marked } from "marked";
import { sanitizeMarkdownFragment, secureMarkdownLinks } from "../../shared/markdown-fragment.ts";

export function FocusMarkdown(props: { text: string; empty?: string; class?: string }) {
  let host: HTMLDivElement | undefined;
  createEffect(() => {
    if (!host) return;
    if (!props.text.trim()) {
      host.replaceChildren();
      if (props.empty) {
        const span = document.createElement("span");
        span.className = "focus-empty-placeholder";
        span.textContent = props.empty;
        host.appendChild(span);
      }
      return;
    }
    const html = marked.parse(props.text, { async: false, gfm: true, breaks: true });
    const fragment = sanitizeMarkdownFragment(typeof html === "string" ? html : "");
    secureMarkdownLinks(fragment);
    host.replaceChildren(fragment);
  });
  return <div ref={host} class={props.class ? `focus-md ${props.class}` : "focus-md"} />;
}
