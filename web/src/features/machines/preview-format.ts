import { audioMimeType, videoMimeType } from "../../../../src/protocol/local-report-protocol.ts";

const formats = {
  html: { provider: "static", extensions: ["html", "htm"] },
  markdown: { provider: "static", extensions: ["md", "markdown"] },
  image: { provider: "static", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico"] },
  raster: { provider: "raster", extensions: ["bmp", "avif", "heic", "heif", "tif", "tiff"], stream: true },
  docx: { provider: "document", extensions: ["docx"], stream: true },
  pptx: { provider: "document", extensions: ["pptx"], stream: true },
  notebook: { provider: "document", extensions: ["ipynb"] },
  archive: { provider: "archive", extensions: ["zip", "tar", "gz", "tgz", "7z"], stream: true },
  csv: { provider: "table", extensions: ["csv"] },
  tsv: { provider: "table", extensions: ["tsv"] },
  xlsx: { provider: "table", extensions: ["xlsx"], stream: true },
  rds: { provider: "table", extensions: ["rds"], stream: true },
  json: { provider: "json", extensions: ["json"] },
  jsonl: { provider: "json", extensions: ["jsonl", "ndjson"] },
  pdf: { provider: "pdf", extensions: ["pdf"], stream: true },
  video: { provider: "media", extensions: [], stream: true },
  audio: { provider: "media", extensions: [], stream: true },
} as const;

export type PreviewFormat = keyof typeof formats;
export type PreviewProvider = typeof formats[PreviewFormat]["provider"];
const byExtension = new Map<string, PreviewFormat>();
for (const key of Object.keys(formats) as PreviewFormat[]) {
  for (const extension of formats[key].extensions) byExtension.set(extension, key);
}

export function previewFormat(path: string) {
  const key = videoMimeType(path) ? "video" : audioMimeType(path) ? "audio"
    : byExtension.get(/\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? "");
  if (!key) return;
  const format = formats[key];
  return { key, provider: format.provider, stream: "stream" in format };
}
