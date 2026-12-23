import { read, utils } from "@e965/xlsx";
import { boundedOfficeZip } from "./office-zip.ts";
import { rowLimit, columnLimit, cellLimit, type PreviewTable } from "./table-data.ts";

let workbook: Uint8Array;
function worksheet(bytes?: Uint8Array, selected?: string): PreviewTable {
  if (bytes) workbook = boundedOfficeZip(bytes, "xlsx");
  const options = { type: "array" as const, sheetRows: rowLimit + 1, cellFormula: true, sheetStubs: true, cellHTML: false };
  const book = read(workbook, { ...options, sheets: selected ?? 0 });
  const sheets = book.SheetNames;
  if (selected && !sheets.includes(selected)) return worksheet();
  const sheet = selected ?? sheets[0];
  const data = book.Sheets[sheet];
  if (!data) throw new Error("Missing worksheet");
  const rows: string[][] = [];
  if (!data["!ref"]) return { sheets, sheet, rows, truncated: false };
  const { e } = utils.decode_range(data["!fullref"] ?? data["!ref"]);
  const columns = Math.min(columnLimit, e.c + 1);
  const count = Math.min(rowLimit, e.r + 1, Math.floor(cellLimit / columns));
  let chars = 0;
  for (let r = 0; r < count; r++) {
    const row: string[] = [];
    for (let c = 0; c < columns; c++) {
      const cell = data[utils.encode_cell({ r, c })];
      // SheetJS may supply a synthetic zero for a formula stub that has no cached result.
      const value = cell?.f && (cell.t === "z" || cell.v == null && cell.w == null)
        ? `=${cell.f}` : cell ? utils.format_cell(cell) ?? "" : "";
      if ((chars += value.length) > 4 * 1024 * 1024) return { sheets, sheet, rows, truncated: true };
      row.push(value);
    }
    rows.push(row);
  }
  return { sheets, sheet, rows, truncated: count <= e.r || columns <= e.c };
}

self.onmessage = ({ data }: MessageEvent<{ bytes?: Uint8Array; sheet?: string }>) => {
  try { self.postMessage(worksheet(data.bytes, data.sheet)); }
  catch { self.postMessage(null); }
};
