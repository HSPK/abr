import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { audioMimeType, FILE_SERVE_CHUNK_BYTES, videoMimeType } from "../protocol/local-report-protocol.js";
import { workspaceQuerySchema, type WorkspaceCall } from "../protocol/machine-workspace-protocol.js";
import { HttpError } from "../shared/service.js";
import { openFileDownload } from "../workspace/file-download.js";

function byteRange(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size, Number(match[2]) + 1) : size;
  if (start < end) return { start, end };
}

export async function sendFileDownload(response: ServerResponse, params: URLSearchParams, machineId: string, call: WorkspaceCall,
  media?: { range: string | undefined; audio?: boolean }) {
  const root = params.get("root"), revision = params.get("revision");
  const parsed = workspaceQuerySchema.safeParse({ operation: "file-serve", path: params.get("path"), cwd: root, root,
    revision, offset: 0, length: media?.range !== undefined ? 0 : FILE_SERVE_CHUNK_BYTES });
  if (!root || !revision || !parsed.success || parsed.data.operation !== "file-serve") throw new HttpError(400, "Invalid download target");
  const mime = media && (media.audio ? audioMimeType : videoMimeType)(parsed.data.path);
  if (media && !mime) throw new HttpError(415, `This file is not a supported ${media.audio ? "audio" : "video"} type`);
  const download = await openFileDownload(query => call(machineId, query), parsed.data);
  if (response.destroyed) return;
  const name = download.name.replace(/[/\\\u0000-\u001f\u007f]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
  const range = media?.range === undefined ? undefined : byteRange(media.range, download.size);
  if (media?.range !== undefined && !range) {
    response.writeHead(416, { "content-range": `bytes */${download.size}`, "accept-ranges": "bytes", "cache-control": "private, no-store" });
    response.end(); return;
  }
  response.writeHead(range ? 206 : 200, {
    "content-disposition": `attachment; filename="${name.replace(/[^A-Za-z0-9._ -]/g, "_")}"; filename*=UTF-8''${encoded}`,
    "content-type": mime || "application/octet-stream", "content-length": range ? range.end - range.start : download.size, "cache-control": "private, no-store",
    ...(media ? { "accept-ranges": "bytes" } : {}),
    ...(range ? { "content-range": `bytes ${range.start}-${range.end - 1}/${download.size}` } : {}),
    "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
  });
  await pipeline(download.chunks(range?.start, range?.end), response);
}
