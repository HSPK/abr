const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
export const MAX_HISTORY_IMAGE_BYTES = 448 * 1024;
export const MAX_HISTORY_IMAGE_BASE64 = Math.ceil(MAX_HISTORY_IMAGE_BYTES / 3) * 4;
export const MAX_HISTORY_IMAGE_TOTAL_BYTES = 16 * 1024 * 1024;
export const historyImageTypes = ["image/png", "image/jpeg", "image/webp"];
export function messageImages(data) {
  if (!object(data)) return [];
  if (Array.isArray(data.images)) return data.images.slice(0, 16).filter(item => object(item) &&
    Number.isInteger(item.index) && item.index >= 0 && item.index < 16 && historyImageTypes.includes(item.mimeType) &&
    typeof item.name === "string" && item.name.length <= 256).map(item => ({ index: item.index, mimeType: item.mimeType, name: item.name }));
  if (!Array.isArray(data.attachments)) return [];
  return data.attachments.slice(0, 16).flatMap((item, index) => {
    if (!object(item) || !["blob", "file"].includes(item.type) || !historyImageTypes.includes(item.mimeType)) return [];
    return [{ index, mimeType: item.mimeType, name: typeof item.displayName === "string" ? item.displayName.slice(0, 256) : `Image ${index + 1}` }];
  });
}
export function imageToken(name) { return `[Image](abr-image:${encodeURIComponent(name).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)})`; }
export function splitImageText(text, names) {
  const allowed = new Set(names), parts = [];
  const pattern = /\[Image\]\(abr-image:([^\s)]+)\)/g;
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    let name;
    try { name = decodeURIComponent(match[1]); } catch { continue; }
    if (!allowed.has(name)) continue;
    if (match.index > start) parts.push({ type: "text", text: text.slice(start, match.index) });
    parts.push({ type: "image", name });
    start = match.index + match[0].length;
  }
  if (start < text.length || !parts.length) parts.push({ type: "text", text: text.slice(start) });
  return parts;
}
