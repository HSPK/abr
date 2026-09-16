export interface DetailSnapshot {
  text: string;
  truncated: boolean;
  redacted: boolean;
}

export function detailSnapshot(value: unknown, secrets?: readonly string[]): DetailSnapshot;
