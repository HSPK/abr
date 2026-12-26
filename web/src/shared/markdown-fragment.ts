import DOMPurify from "dompurify";
import { Marked, type MarkedExtension, type Renderer } from "marked";
import { localFileReference } from "../../../src/protocol/local-report-protocol.ts";

const parser = new Marked();

interface MarkdownOptions {
  breaks?: boolean;
  extension?: MarkedExtension;
  renderer?: Renderer;
}

// Only the sandboxed file preview sanitizes the whole document in its own window.
export function markdownHtml(source: string, { breaks, extension, renderer }: MarkdownOptions = {}) {
  const engine = extension ? new Marked(extension) : parser;
  return engine.parse(source, { async: false, gfm: true, breaks, renderer });
}

export function markdownFragment(source: string, options?: MarkdownOptions) {
  const html = markdownHtml(source, options);
  return { fragment: sanitizeMarkdownFragment(html), htmlLength: html.length };
}

export function sanitizeMarkdownFragment(html: string) {
  return DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ["p", "br", "strong", "em", "del", "a", "pre", "code", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "hr", "table", "thead", "tbody", "tr", "th", "td", "span"],
    ALLOWED_ATTR: ["href", "title", "start", "data-abr-table", "data-abr-math"],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|file):|sandbox:\/(?![/\\])|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  });
}

export function secureMarkdownLinks(fragment: DocumentFragment, localLink?: (href: string) => (() => void) | null | undefined) {
  for (const anchor of fragment.querySelectorAll("a")) {
    try {
      const href = anchor.getAttribute("href");
      const local = href && localFileReference(href);
      if (local) {
        const open = localLink?.(href!);
        if (!open) { anchor.replaceWith(document.createTextNode(anchor.textContent ?? "")); continue; }
        anchor.href = "#";
        anchor.classList.add("local-report-link");
        anchor.title = local.path;
        anchor.addEventListener("click", event => { event.preventDefault(); open(); });
        continue;
      }
      const destination = href;
      const url = destination && new URL(destination, location.origin);
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        anchor.replaceWith(document.createTextNode(anchor.textContent ?? "")); continue;
      }
      const preview = href && /^http:\/\//i.test(href) && localLink?.(href);
      if (preview) {
        anchor.href = "#";
        anchor.addEventListener("click", event => { event.preventDefault(); preview(); });
        continue;
      }
      anchor.href = url.href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.referrerPolicy = "no-referrer";
    } catch { anchor.replaceWith(document.createTextNode(anchor.textContent ?? "")); }
  }
}
