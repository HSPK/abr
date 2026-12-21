export const credentialField: RegExp;
export interface DetailSnapshot {
  text: string;
  truncated: boolean;
  redacted: boolean;
}

export function textSnapshot(value: string, secrets?: readonly string[], limit?: number): DetailSnapshot;

export function detailSnapshot(value: unknown, secrets?: readonly string[], options?: {
  limit?: number; maxDepth?: number; maxItems?: number;
}): DetailSnapshot;
