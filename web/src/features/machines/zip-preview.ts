import { Reader, ZipReader, type Entry } from "@zip.js/zip.js/index-native.js";
import type { ArchiveItem } from "./archive-worker.ts";
import type { previewReader } from "./preview-bytes.ts";

// Keep just the last read: the directory usually fits in the initial end-of-file window.
class ZipSource extends Reader<number> {
  private window?: { start: number; bytes: Uint8Array };
  constructor(size: number, private read: ReturnType<typeof previewReader>, public signal: AbortSignal) {
    super(size);
    this.size = size;
  }
  async readUint8Array(start: number, length: number) {
    const end = Math.min(this.size, start + length);
    this.signal.throwIfAborted();
    if (end === start) return new Uint8Array();
    if (length > 4 * 1024 * 1024) throw new Error("ZIP directory too large");
    const cached = this.window;
    if (cached && start >= cached.start && end <= cached.start + cached.bytes.length)
      return cached.bytes.slice(start - cached.start, end - cached.start);
    const bytes = await this.read(start, end, this.signal);
    if (bytes.length <= 256 * 1024) this.window = { start, bytes };
    return bytes;
  }
}

export async function openZip(size: number, read: ReturnType<typeof previewReader>, signal: AbortSignal) {
  const source = new ZipSource(size, read, signal);
  const legacy = new TextDecoder("gb18030", { fatal: true });
  const reader = new ZipReader(source, {
    useWebWorkers: false, checkSignature: true, useCompressionStream: true,
    decodeText(bytes, encoding, type) {
      if (type !== "filename" || encoding === "utf-8") return;
      try {
        const name = legacy.decode(bytes);
        if (/\p{Script=Han}/u.test(name)) return name;
      } catch { /* Fall back to the ZIP default for non-Chinese legacy names. */ }
    },
  });
  signal.addEventListener("abort", () => void reader.close(), { once: true });
  const entries: Entry[] = [], items: ArchiveItem[] = [];
  for await (const entry of reader.getEntriesGenerator({ signal })) {
    if (entries.length >= 4096) throw new Error("Too many entries");
    items.push({ path: entry.filename, size: entry.uncompressedSize, directory: entry.directory,
      index: entries.length, readable: !entry.directory && !entry.encrypted && !entry.symlink });
    entries.push(entry);
  }
  async function extract(item: ArchiveItem, cancel: AbortSignal) {
    const entry = entries[item.index];
    if (!item.readable || !entry || entry.directory) throw new Error("Unavailable entry");
    source.signal = AbortSignal.any([signal, cancel]);
    const bytes = new Uint8Array(item.size);
    let length = 0;
    await entry.getData(new WritableStream<Uint8Array>({
      write(chunk) { bytes.set(chunk, length); length += chunk.length; },
    }), { signal: source.signal });
    if (length !== bytes.length) throw new Error("Incomplete entry");
    return bytes;
  }
  return { items, extract };
}
