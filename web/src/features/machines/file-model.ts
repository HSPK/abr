import type { GitLineRange, WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
export type Directory = Extract<WorkspaceReply, { operation: "directory" }>;
export type FileEntry = Directory["entries"][number];
export function gitLineStatus(ranges: readonly GitLineRange[], line: number) {
  // Git hunks and legacy per-line replies are ordered; later deletion anchors win ties.
  let low = 0, high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle]!.start <= line) low = middle + 1;
    else high = middle;
  }
  const range = ranges[low - 1];
  return range && line <= range.end ? range.status : undefined;
}
export function fileSize(bytes: number | null) {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const unit = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${["B", "KiB", "MiB", "GiB"][unit]}`;
}
