import { normalizeCitations, type CitationSource } from "../../../../extensions/copilot/citations.mjs";

const marker = /\uE200cite\uE202([^\uE200\uE201\r\n]{1,2048})\uE201/g;

export function renderCitations(fragment: DocumentFragment, raw: unknown, contentLength: number, sanitize: (text: string) => string) {
  const citations = normalizeCitations(raw, sanitize);
  const sources = new Map(citations?.sources.map(source => [source.id, source]));
  const used = new Map<string, number>();
  const doc = fragment.ownerDocument;
  let remaining = 128, missing = false;
  function unavailable() {
    const span = doc.createElement("span");
    span.className = "citation-unavailable";
    span.textContent = "Source unavailable";
    span.title = "No verifiable source mapping was provided.";
    return span;
  }
  function label(source: CitationSource) {
    return source.title || source.path || (source.url ? new URL(source.url).hostname : "");
  }
  function reference(id: string, inline: boolean) {
    const source = sources.get(id);
    if (!source || !label(source)) { missing = true; return unavailable(); }
    if (!used.has(id)) used.set(id, used.size + 1);
    const number = used.get(id)!;
    const element = doc.createElement(source.url ? "a" : "span");
    element.className = inline ? "message-citation" : "citation-source";
    element.textContent = inline ? `[${number}]` : `[${number}] ${label(source)}`;
    element.title = [label(source), source.url || source.path].filter(Boolean).join("\n");
    if (element instanceof HTMLAnchorElement && source.url) {
      element.href = source.url;
      element.target = "_blank";
      element.rel = "noopener noreferrer";
      element.referrerPolicy = "no-referrer";
      element.setAttribute("aria-label", `Source ${number}: ${label(source)}`);
    }
    return element;
  }
  const walker = doc.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.includes("\uE200cite\uE202") && !node.parentElement?.closest("pre,code,a")) texts.push(node as Text);
  }
  for (const text of texts) {
    const value = text.data, replacement = doc.createDocumentFragment();
    let start = 0;
    for (const match of value.matchAll(marker)) {
      replacement.append(doc.createTextNode(value.slice(start, match.index)));
      const ids = [...new Set(match[1]!.split("\uE202"))].slice(0, 8);
      let unavailableShown = false;
      for (const id of ids) {
        if (remaining-- <= 0) break;
        const source = sources.get(id);
        if (!source || !label(source)) {
          if (!unavailableShown) replacement.append(unavailable());
          unavailableShown = missing = true;
        } else replacement.append(reference(id, true));
      }
      start = match.index! + match[0].length;
    }
    if (start) {
      replacement.append(doc.createTextNode(value.slice(start)));
      text.replaceWith(replacement);
    }
  }
  const structured = citations?.spans.length
    ? citations.spans.filter(span => span.startIndex < contentLength).flatMap(span => span.references.map(reference => reference.sourceId))
    : citations?.sources.map(source => source.id) ?? [];
  let unresolved = false;
  for (const id of new Set(structured)) {
    const source = sources.get(id);
    if (source && label(source)) {
      if (!used.has(id)) used.set(id, used.size + 1);
    } else unresolved = true;
  }
  if (used.size || unresolved && !missing) {
    const list = doc.createElement("div");
    list.className = "message-citations";
    list.setAttribute("role", "list");
    list.setAttribute("aria-label", "Sources");
    for (const id of used.keys()) {
      const item = doc.createElement("span");
      item.setAttribute("role", "listitem");
      item.append(reference(id, false));
      list.append(item);
    }
    if (unresolved && !missing) list.append(unavailable());
    fragment.append(list);
  }
}
