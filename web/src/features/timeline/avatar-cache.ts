const MAX_IMAGE_BYTES = 512 * 1024;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const CACHE_MS = 60 * 60 * 1000;
const ERROR_CACHE_MS = 30 * 1000;

interface AvatarEntry {
  expiresAt: number;
  bytes: number;
  url?: string;
  pending?: Promise<string>;
  controller?: AbortController;
}

export class AvatarCache {
  private entries = new Map<string, AvatarEntry>();
  private bytes = 0;
  private readonly request: typeof fetch;
  private readonly now: () => number;
  constructor(request: typeof fetch = (...args) => fetch(...args), now: () => number = Date.now) { this.request = request; this.now = now; }

  read(source: string): string | Promise<string> {
    const match = /^\/api\/sessions\/[^/?#]+\/avatar\?login=([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)$/i.exec(source);
    if (!match) throw new Error("Invalid avatar source");
    const key = match[1]!.toLowerCase();
    const cached = this.entries.get(key);
    if (cached) {
      if (cached.expiresAt > this.now()) {
        this.entries.delete(key); this.entries.set(key, cached);
        if (cached.url) return cached.url;
        if (cached.pending) return cached.pending;
        throw new Error("Avatar unavailable");
      }
      this.remove(key);
    }
    const entry: AvatarEntry = { expiresAt: Infinity, bytes: 0, controller: new AbortController() };
    this.entries.set(key, entry);
    this.trim();
    entry.pending = this.load(source, key, entry).catch(error => {
      entry.expiresAt = this.now() + ERROR_CACHE_MS;
      throw error;
    }).finally(() => { delete entry.pending; delete entry.controller; });
    return entry.pending;
  }

  private async load(source: string, key: string, entry: AvatarEntry) {
    const controller = entry.controller!;
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await this.request(source, { signal: controller.signal, credentials: "same-origin",
        mode: "same-origin", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
        headers: { Accept: "image/png,image/jpeg,image/gif,image/webp" } });
      const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      const length = response.headers.get("content-length");
      if (!response.ok || !response.body || !type || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(type) ||
          length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_IMAGE_BYTES)) {
        await response.body?.cancel();
        throw new Error("Avatar unavailable");
      }
      const reader = response.body.getReader();
      const chunks: BlobPart[] = [];
      let bytes = 0;
      try {
        for (;;) {
          controller.signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_IMAGE_BYTES) throw new Error("Avatar is too large");
          chunks.push(new Uint8Array(value));
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      controller.signal.throwIfAborted();
      if (!bytes || this.entries.get(key) !== entry) throw new Error("Avatar source changed");
      entry.url = URL.createObjectURL(new Blob(chunks, { type }));
      entry.bytes = bytes;
      entry.expiresAt = this.now() + CACHE_MS;
      this.bytes += bytes;
      this.entries.delete(key); this.entries.set(key, entry);
      this.trim();
      return entry.url;
    } finally { clearTimeout(timeout); }
  }

  private remove(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
    entry.controller?.abort();
    if (entry.url) URL.revokeObjectURL(entry.url);
  }
  private trim() {
    while (this.entries.size > MAX_CACHE_ENTRIES || this.bytes > MAX_CACHE_BYTES) this.remove(this.entries.keys().next().value!);
  }
  clear() { for (const key of this.entries.keys()) this.remove(key); }
}
