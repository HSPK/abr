import { readRds } from "datareader-rds";
import { cellLimit, columnLimit, rowLimit, type PreviewTable } from "./table-data.ts";

async function rdsTable(bytes: Uint8Array): Promise<PreviewTable> {
  const data = await readRds(bytes, { maxCells: 1_000_000, maxInflatedBytes: 32 * 1024 * 1024 });
  const { rows: records, variables } = data.sheets[0];
  const columns = variables.slice(0, columnLimit);
  if (!columns.length) return { rows: [], truncated: false };
  const rows = [columns.map(column => column.name)];
  const count = Math.min(records.length, rowLimit - 1, Math.floor(cellLimit / columns.length) - 1);
  let chars = 0;
  for (let index = 0; index < count; index++) {
    const values = columns.map((column, i) => {
      const value = records[index][i];
      if (value === null) return "NA";
      if (value instanceof Date) return column.rClass === "Date" ? value.toISOString().slice(0, 10) : value.toISOString();
      return String(value);
    });
    chars += values.reduce((sum, value) => sum + value.length, 0);
    if (chars > 4 * 1024 * 1024) break;
    rows.push(values);
  }
  return { rows, truncated: rows.length - 1 < records.length || columns.length < variables.length };
}

self.onmessage = ({ data }: MessageEvent<{ bytes: Uint8Array }>) => {
  void rdsTable(data.bytes).then(table => self.postMessage(table)).catch(() => self.postMessage(null));
};
