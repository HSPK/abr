import { FILE_SERVE_CHUNK_BYTES } from "../protocol/local-report-protocol.js";
import type { WorkspaceQuery, WorkspaceReply } from "../protocol/machine-workspace-protocol.js";

type FileRead = Extract<WorkspaceQuery, { operation: "file-serve" }>;

export async function openFileDownload(read: (query: FileRead) => Promise<WorkspaceReply>, initial: FileRead) {
  const first = await read(initial);
  if (first.operation !== "file-serve" || first.offset !== 0 ||
      initial.revision !== undefined && first.revision !== initial.revision ||
      initial.root !== undefined && (first.root !== initial.root || first.path !== initial.path)) {
    throw new Error("File transfer binding changed");
  }
  function decode(data: string, remaining: number) {
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > FILE_SERVE_CHUNK_BYTES || bytes.length > remaining || (!bytes.length && remaining > 0) ||
        bytes.toString("base64") !== data) throw new Error("Invalid file transfer chunk");
    return bytes;
  }
  const { size, path, root, revision, name } = first;
  const start = decode(first.data, size);
  async function* chunks() {
    yield start;
    for (let offset = start.length; offset < size;) {
      const next = await read({ ...initial, offset, path, root, revision });
      if (next.operation !== "file-serve" || next.offset !== offset || next.size !== size ||
          next.path !== path || next.root !== root || next.revision !== revision) throw new Error("File transfer binding changed");
      const bytes = decode(next.data, size - offset);
      offset += bytes.length;
      yield bytes;
    }
  }
  return { size, path, revision, name, chunks };
}
