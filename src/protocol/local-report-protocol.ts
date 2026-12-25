export const FILE_SERVE_CHUNK_BYTES = 256 * 1024;
export const FILE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
const videoTypes = new Map([
  ["mp4", "video/mp4"], ["m4v", "video/mp4"], ["webm", "video/webm"],
  ["mov", "video/quicktime"], ["ogv", "video/ogg"],
]);
const audioTypes = new Map([
  ["mp3", "audio/mpeg"], ["wav", "audio/wav"], ["flac", "audio/flac"],
  ["ogg", "audio/ogg"], ["oga", "audio/ogg"], ["opus", "audio/ogg"],
  ["m4a", "audio/mp4"], ["aac", "audio/aac"],
]);
export function audioMimeType(path: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1];
  return extension && audioTypes.get(extension.toLowerCase());
}
export function videoMimeType(path: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1];
  return extension && videoTypes.get(extension.toLowerCase());
}
export function localFileReference(href: string): { path: string; fragment: string; search?: string } | null {
  const value = href.trim();
  if (!value || value.length > 8192 || /[\u0000-\u001f\u007f]/u.test(value) || value.startsWith("#") || value.startsWith("//")) return null;
  try {
    if (/^file:/i.test(value)) {
      const url = new URL(value);
      if (url.protocol !== "file:" || url.host && url.host !== "localhost" || url.username || url.password) return null;
      const path = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:\/)/, "$1");
      if (!path || /[\u0000-\u001f\u007f]/u.test(path)) return null;
      return { path, fragment: url.hash.slice(1), ...(url.search ? { search: url.search } : {}) };
    }
    const sandbox = /^sandbox:\//i.test(value);
    if (!sandbox && /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) return null;
    const [withoutHash, ...hash] = (sandbox ? value.slice("sandbox:".length) : value).split("#");
    const path = decodeURIComponent(withoutHash!.split("?", 1)[0]!);
    if (!path || /[\u0000-\u001f\u007f]/u.test(path) || path.startsWith("//") || path.startsWith("\\\\")) return null;
    if (sandbox && path.includes("\\")) return null;
    if (!/^(?:\/|\.{1,2}\/|[A-Za-z]:[\\/])/.test(path) && !/\.[a-z0-9]{1,12}$/i.test(path)) return null;
    const query = withoutHash!.indexOf("?");
    return { path, fragment: hash.join("#"), ...(query >= 0 ? { search: withoutHash!.slice(query) } : {}) };
  } catch { return null; }
}
