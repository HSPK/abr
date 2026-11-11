import type { WorkspaceReply } from "../../../../src/machine-workspace-protocol.ts";
export type Directory = Extract<WorkspaceReply, { operation: "directory" }>;
export type FileEntry = Directory["entries"][number];
export function fileSize(bytes: number | null) {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const unit = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${["B", "KiB", "MiB", "GiB"][unit]}`;
}
