import type { Session } from "../protocol.js";

const LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const HOSTS = new Set(["github.com", "avatars.githubusercontent.com"]);
const MAX_IMAGE_BYTES = 512 * 1024;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 128;
const MAX_IN_FLIGHT = 8;
const CACHE_MS = 60 * 60 * 1000;
const ERROR_CACHE_MS = 30 * 1000;
const TIMEOUT_MS = 5000;

export class AvatarError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface AvatarImage {
  body: Buffer;
  type: string;
}
interface CacheEntry {
  expiresAt: number;
  image?: AvatarImage;
  error?: AvatarError;
}

export function sessionAvatarLogin(session: Session | undefined, expectedLogin: string | null): string {
  if (!session) throw new AvatarError(404, "Session not found");
  if (!expectedLogin || !LOGIN.test(expectedLogin)) throw new AvatarError(400, "Invalid GitHub login");
  if (!session.user || session.user.login.toLowerCase() !== expectedLogin.toLowerCase()) {
    throw new AvatarError(409, "Avatar login does not match the recorded session user");
  }
  if (session.user.host?.toLowerCase() !== "github.com") {
    throw new AvatarError(403, "Only recorded public github.com identities support avatars");
  }
  return expectedLogin.toLowerCase();
}

function safeUrl(url: URL): boolean {
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    !url.hash && HOSTS.has(url.hostname);
}

function rasterImage(type: string, bytes: Buffer): boolean {
  if (type === "image/png") return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === "image/gif") return bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a";
  return type === "image/webp" && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
}

export class GitHubAvatars {
  readonly #cache = new Map<string, CacheEntry>();
  readonly #pending = new Map<string, Promise<AvatarImage>>();
  #bytes = 0;

  constructor(private readonly fetchImage: typeof fetch = fetch, private readonly now: () => number = Date.now) {}

  async get(login: string): Promise<AvatarImage> {
    if (!LOGIN.test(login)) throw new AvatarError(400, "Invalid GitHub login");
    const key = login.toLowerCase();
    const cached = this.#cache.get(key);
    if (cached) {
      this.#cache.delete(key);
      if (cached.expiresAt > this.now()) {
        this.#cache.set(key, cached);
        if (cached.error) throw cached.error;
        return cached.image!;
      }
      this.#bytes -= cached.image?.body.length ?? 0;
    }
    const existing = this.#pending.get(key);
    if (existing) return existing;
    if (this.#pending.size >= MAX_IN_FLIGHT) throw new AvatarError(429, "Too many concurrent avatar requests");
    const pending = this.#download(key).then((image) => {
      this.#put(key, { image, expiresAt: this.now() + CACHE_MS });
      return image;
    }).catch((error: unknown) => {
      const failure = error instanceof AvatarError ? error : new AvatarError(502, "GitHub avatar fetch failed");
      this.#put(key, { error: failure, expiresAt: this.now() + ERROR_CACHE_MS });
      throw failure;
    }).finally(() => { this.#pending.delete(key); });
    this.#pending.set(key, pending);
    return pending;
  }

  #put(key: string, entry: CacheEntry): void {
    this.#cache.set(key, entry);
    this.#bytes += entry.image?.body.length ?? 0;
    while (this.#cache.size > MAX_CACHE_ENTRIES || this.#bytes > MAX_CACHE_BYTES) {
      const oldest = this.#cache.keys().next().value!;
      this.#bytes -= this.#cache.get(oldest)?.image?.body.length ?? 0;
      this.#cache.delete(oldest);
    }
  }

  async #download(login: string): Promise<AvatarImage> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let url = new URL(`https://github.com/${encodeURIComponent(login)}.png?size=64`);
    try {
      for (let redirects = 0; redirects <= 3; redirects++) {
        if (!safeUrl(url)) throw new AvatarError(502, "GitHub avatar redirect is not allowed");
        const response = await this.fetchImage(url, {
          redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal,
          headers: { accept: "image/png,image/jpeg,image/gif,image/webp" },
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          const location = response.headers.get("location");
          if (!location || location.length > 2048 || redirects === 3) throw new AvatarError(502, "Invalid GitHub avatar redirect");
          try { url = new URL(location, url); }
          catch { throw new AvatarError(502, "Invalid GitHub avatar redirect"); }
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new AvatarError(response.status === 404 ? 404 : 502, "GitHub avatar is unavailable");
        }
        const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
        const length = response.headers.get("content-length");
        if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(type) ||
            (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_IMAGE_BYTES))) {
          await response.body?.cancel();
          throw new AvatarError(502, "GitHub avatar is not a supported bounded raster image");
        }
        if (!response.body) throw new AvatarError(502, "GitHub avatar response is empty");
        const reader = response.body.getReader();
        const chunks: Buffer[] = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_IMAGE_BYTES) throw new AvatarError(502, "GitHub avatar image is too large");
            chunks.push(Buffer.from(value));
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        const body = Buffer.concat(chunks, size);
        if (!rasterImage(type, body)) throw new AvatarError(502, "Invalid GitHub avatar image");
        return { body, type };
      }
      throw new AvatarError(502, "Too many GitHub avatar redirects");
    } catch (error) {
      if (controller.signal.aborted) throw new AvatarError(504, "GitHub avatar request timed out");
      throw error;
    } finally { clearTimeout(timeout); }
  }
}
