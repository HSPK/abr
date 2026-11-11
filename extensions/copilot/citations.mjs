const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const encoder = new TextEncoder();
const maxBytes = 16384;
const identifier = value => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);

export function citationUrl(value) {
  if (typeof value !== "string" || value.length > 4096 || /[\u0000-\u0020\u007f]|\[redacted/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.href.length <= 4096 ? url.href : undefined;
  } catch { return undefined; }
}

export function normalizeCitations(value, sanitize = text => text) {
  if (!record(value)) return undefined;
  const sources = [], spans = [], seen = new Set(), duplicate = new Set();
  let bytes = 32;
  const fits = item => {
    const size = encoder.encode(JSON.stringify(item)).length + 1;
    if (bytes + size > maxBytes) return false;
    bytes += size; return true;
  };
  const cleanId = id => identifier(id) && sanitize(id) === id && !/\[redacted/i.test(id) ? id : undefined;
  const text = (input, limit) => {
    if (typeof input !== "string" || input.length > limit) return undefined;
    const clean = sanitize(input);
    return clean.length <= limit ? clean : undefined;
  };
  for (const source of (Array.isArray(value.sources) ? value.sources : []).slice(0, 32)) {
    if (!record(source)) continue;
    const id = cleanId(source.id);
    if (!id) continue;
    if (seen.has(id)) { duplicate.add(id); continue; }
    seen.add(id);
    const title = text(source.title, 512), path = text(source.path, 1024), provider = text(source.provider, 64);
    const url = typeof source.url === "string" && source.url.length <= 4096 && sanitize(source.url) === source.url
      ? citationUrl(source.url) : undefined;
    const item = { id, ...(title ? { title } : {}), ...(path ? { path } : {}), ...(provider ? { provider } : {}), ...(url ? { url } : {}) };
    if (fits(item)) sources.push(item);
  }
  for (const span of (Array.isArray(value.spans) ? value.spans : []).slice(0, 64)) {
    if (!record(span) || !Number.isSafeInteger(span.startIndex) || !Number.isSafeInteger(span.endIndex) ||
        span.startIndex < 0 || span.endIndex <= span.startIndex || !Array.isArray(span.references)) continue;
    const references = [];
    for (const reference of span.references.slice(0, 8)) {
      const sourceId = record(reference) ? cleanId(reference.sourceId) : undefined;
      if (sourceId && !references.some(item => item.sourceId === sourceId)) references.push({ sourceId });
    }
    if (references.length) {
      const item = { startIndex: span.startIndex, endIndex: span.endIndex, references };
      if (fits(item)) spans.push(item);
    }
  }
  const unambiguous = sources.filter(source => !duplicate.has(source.id));
  return unambiguous.length || spans.length ? { sources: unambiguous, spans } : undefined;
}
