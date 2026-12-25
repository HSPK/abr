export function previewOrigins(value: string, appHost: string): string[] | undefined {
  if (value.length > 1024) return;
  const origins = new Set<string>();
  for (const part of value.split(/[\s,]+/).filter(Boolean)) {
    if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?\/?$/i.test(part)) return;
    let url: URL;
    try { url = new URL(part); } catch { return; }
    if (url.host === appHost || url.hostname.endsWith(".")) return;
    origins.add(url.origin);
    if (origins.size > 12) return;
  }
  return [...origins];
}
