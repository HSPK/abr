import { heicTo } from "heic-to/csp";

self.onmessage = async ({ data }: MessageEvent<Uint8Array<ArrayBuffer>>) => {
  try {
    const bitmap = await heicTo({ blob: new Blob([data], { type: "image/heic" }), type: "bitmap" });
    if (bitmap.width * bitmap.height > 24_000_000) throw new Error("Unsupported dimensions");
    self.postMessage(bitmap, { transfer: [bitmap] });
  } catch { self.postMessage(null); }
};
