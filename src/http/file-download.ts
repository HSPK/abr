import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { FILE_SERVE_CHUNK_BYTES } from "../protocol/local-report-protocol.js";
import { workspaceQuerySchema, type WorkspaceCall } from "../protocol/machine-workspace-protocol.js";
import { HttpError } from "../shared/service.js";
import { openFileDownload } from "../workspace/file-download.js";

export async function sendFileDownload(response: ServerResponse, params: URLSearchParams, machineId: string, call: WorkspaceCall) {
  const root = params.get("root"), revision = params.get("revision");
  const parsed = workspaceQuerySchema.safeParse({ operation: "file-serve", path: params.get("path"), cwd: root, root,
    revision, offset: 0, length: FILE_SERVE_CHUNK_BYTES });
  if (!root || !revision || !parsed.success || parsed.data.operation !== "file-serve") throw new HttpError(400, "Invalid download target");
  const download = await openFileDownload(query => call(machineId, query), parsed.data);
  if (response.destroyed) return;
  const name = download.name.replace(/[/\\\u0000-\u001f\u007f]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
  response.writeHead(200, {
    "content-disposition": `attachment; filename="${name.replace(/[^A-Za-z0-9._ -]/g, "_")}"; filename*=UTF-8''${encoded}`,
    "content-type": "application/octet-stream", "content-length": download.size, "cache-control": "private, no-store",
    "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
  });
  await pipeline(download.chunks(), response);
}
