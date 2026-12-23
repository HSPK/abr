export interface PreviewTable {
  rows: string[][];
  truncated: boolean;
  sheets?: string[];
  sheet?: string;
}

export const rowLimit = 5000;
export const columnLimit = 100;
export const cellLimit = 100000;
