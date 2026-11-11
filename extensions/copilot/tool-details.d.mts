export interface DetailSnapshot {
  text: string;
  truncated: boolean;
  redacted: boolean;
}

export function detailSnapshot(value: unknown, secrets?: readonly string[], options?: {
  limit?: number; maxDepth?: number; maxItems?: number;
}): DetailSnapshot;
