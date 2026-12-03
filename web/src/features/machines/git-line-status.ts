import type { GitLineRange } from "../../../../src/protocol/machine-workspace-protocol.ts";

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
