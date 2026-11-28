import { createStore, type SetStoreFunction } from "solid-js/store";

const MAX_IMAGE_BYTES = 512 * 1024;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const CACHE_MS = 60 * 60 * 1000;
const ERROR_CACHE_MS = 30 * 1000;

interface AvatarState { url?: string; failed: boolean }
interface AvatarEntry {
  expiresAt: number;
  bytes: number;
  state: AvatarState;
  update: SetStoreFunction<AvatarState>;
  controller?: AbortController;
}

export class AvatarCache {
  private entries = new Map<string, AvatarEntry>();
  private bytes = 0;
  private readonly request: typeof fetch;
  private readonly now: () => number;
  private readonly decode: (url: string, signal: AbortSignal) => Promise<void>;
  constructor(request: typeof fetch = (...args) => fetch(...args), now: () => number = Date.now,
    decode: (url: string, signal: AbortSignal) => Promise<void> = async (url, signal) => {
      const image = new Image();
      const cancel = () => image.removeAttribute("src");
      signal.addEventListener("abort", cancel, { once: true });
      try { signal.throwIfAborted(); image.src = url; await image.decode(); }
      finally { signal.removeEventListener("abort", cancel); }
    }) { this.request = request; this.now = now; this.decode = decode; }

  read(source: string): AvatarState {
    const match = /^\/api\/sessions\/[^/?#]+\/avatar\?login=([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)$/i.exec(source);
    if (!match) throw new Error("Invalid avatar source");
    const key = match[1]!.toLowerCase();
    let cached = this.entries.get(key);
    if (!cached) {
      const [state, update] = createStore<AvatarState>({ failed: false });
      cached = { expiresAt: -Infinity, bytes: 0, state, update };
    }
    const entry = cached;
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.trim();
    if (entry.expiresAt <= this.now() && !entry.controller) {
      entry.controller = new AbortController();
      void this.load(source, key, entry).catch(() => {
        if (this.entries.get(key) === entry) {
          entry.expiresAt = this.now() + ERROR_CACHE_MS;
          entry.update("failed", true);
        }
      }).finally(() => { delete entry.controller; });
    }
    return entry.state;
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
      const url = URL.createObjectURL(new Blob(chunks, { type }));
      try {
        await this.decode(url, controller.signal);
        controller.signal.throwIfAborted();
        if (this.entries.get(key) !== entry) throw new Error("Avatar source changed");
      } catch (error) { URL.revokeObjectURL(url); throw error; }
      const previous = entry.state.url;
      this.bytes += bytes - entry.bytes;
      entry.bytes = bytes;
      entry.expiresAt = this.now() + CACHE_MS;
      entry.update({ url, failed: false });
      if (previous) URL.revokeObjectURL(previous);
      this.entries.delete(key); this.entries.set(key, entry);
      this.trim();
    } finally { clearTimeout(timeout); }
  }

  private remove(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
    entry.controller?.abort();
    if (entry.state.url) URL.revokeObjectURL(entry.state.url);
    entry.update({ url: undefined, failed: false });
  }

  private trim() {
    while (this.entries.size > MAX_CACHE_ENTRIES || this.bytes > MAX_CACHE_BYTES) this.remove(this.entries.keys().next().value!);
  }
  clear() { for (const key of this.entries.keys()) this.remove(key); }
}

export const avatars = new AvatarCache();
