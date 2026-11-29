import { z } from "zod";

export const FILE_SERVE_CHUNK_BYTES = 256 * 1024;
export const reportRequestSchema = z.object({
  href: z.string().min(1).max(8192),
  generation: z.string().min(1).max(128),
}).strict();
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
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) return null;
    const [withoutHash, ...hash] = value.split("#");
    const path = decodeURIComponent(withoutHash!.split("?", 1)[0]!);
    if (!path || /[\u0000-\u001f\u007f]/u.test(path) || path.startsWith("//") || path.startsWith("\\\\")) return null;
    if (!/^(?:\/|\.{1,2}\/|[A-Za-z]:[\\/])/.test(path) && !/\.[a-z0-9]{1,12}$/i.test(path)) return null;
    const query = withoutHash!.indexOf("?");
    return { path, fragment: hash.join("#"), ...(query >= 0 ? { search: withoutHash!.slice(query) } : {}) };
  } catch { return null; }
}
