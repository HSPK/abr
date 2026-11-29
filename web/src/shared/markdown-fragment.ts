import DOMPurify from "dompurify";
import { localFileReference } from "../../../src/protocol/local-report-protocol.ts";

export function sanitizeMarkdownFragment(html: string) {
  return DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ["p", "br", "strong", "em", "del", "a", "pre", "code", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "hr", "table", "thead", "tbody", "tr", "th", "td", "span"],
    ALLOWED_ATTR: ["href", "title", "start", "data-abr-table", "data-abr-math"],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  });
}

export function secureMarkdownLinks(fragment: DocumentFragment, localLink?: (href: string) => string | null | undefined) {
  for (const anchor of fragment.querySelectorAll("a")) {
    try {
      const href = anchor.getAttribute("href");
      const local = href && localFileReference(href);
      const destination = local ? localLink?.(href!) : href;
      const url = destination && new URL(destination, location.origin);
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        anchor.replaceWith(document.createTextNode(anchor.textContent ?? "")); continue;
      }
      anchor.href = url.href;
      if (local) { anchor.classList.add("local-report-link"); anchor.title = `Open local file: ${local.path}`; }
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.referrerPolicy = "no-referrer";
    } catch { anchor.replaceWith(document.createTextNode(anchor.textContent ?? "")); }
  }
}
