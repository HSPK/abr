import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import { PreviewZoom } from "./preview-position.tsx";
import { loadPreview, previewTask } from "./preview-bytes.ts";
import type { PreviewProps } from "./preview-provider.tsx";
import tiffUrl from "./tiff-worker.ts?worker&url";
import heicUrl from "./heic-worker.ts?worker&url";

async function decode(bytes: Uint8Array<ArrayBuffer>, path: string, signal: AbortSignal) {
  if (/\.tiff?$/i.test(path)) return previewTask<ImageData>(tiffUrl, bytes, signal, [bytes.buffer]);
  if (/\.hei[cf]$/i.test(path)) return previewTask<ImageBitmap>(heicUrl, bytes, signal, [bytes.buffer]);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: /\.bmp$/i.test(path) ? "image/bmp" : "image/avif" }));
  if (signal.aborted || bitmap.width * bitmap.height > 24_000_000) { bitmap.close(); throw new Error("Image unavailable"); }
  return bitmap;
}

export function RasterPreview(props: PreviewProps) {
  const [zoom, setZoom] = createSignal(1);
  let canvas!: HTMLCanvasElement;
  const image = loadPreview(props, 32, "Image could not be decoded or exceeds 24 megapixels. Download the original to view it.",
    async (file, read, signal) => {
      const value = await decode(await read(), file.path, signal);
      try {
        signal.throwIfAborted();
        canvas.width = value.width; canvas.height = value.height;
        const context = canvas.getContext("2d")!;
        if (value instanceof ImageData) context.putImageData(value, 0, 0);
        else context.drawImage(value, 0, 0);
        return true;
      } finally { if (value instanceof ImageBitmap) value.close(); }
    });
  createEffect(() => {
    if (!image()) canvas.width = canvas.height = 0;
  });
  onCleanup(() => { canvas.width = canvas.height = 0; });
  return <>
    <Show when={image()}>
      <div class="document-tools compact-tools">
        <PreviewZoom value={zoom()} change={setZoom} />
      </div>
    </Show>
    <div class="document-scroll raster-preview">
      <canvas ref={canvas} role="img" aria-label="Image preview" hidden={!image()} style={{ width: `${zoom() * 100}%` }} />
    </div>
  </>;
}
