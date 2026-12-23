import Papa from "papaparse";
import { rowLimit, columnLimit, cellLimit, type PreviewTable } from "./table-data.ts";

function parseDelimited(text: string, delimiter: string, truncated: boolean): PreviewTable {
  const rows: string[][] = [];
  const incomplete = truncated;
  let cells = 0, previous = 0;
  Papa.parse<string[]>(text, {
    delimiter, skipEmptyLines: false,
    step({ data, errors, meta }, parser) {
      // The synthetic row after a final newline consumes no input.
      if (meta.cursor === previous) return;
      previous = meta.cursor;
      if (incomplete && meta.cursor >= text.length &&
        (!/[\r\n]$/.test(text) || errors.some(error => error.code === "MissingQuotes"))) return;
      if (errors.length) throw new Error("Malformed delimited file");
      if (rows.length >= rowLimit || (cells += data.length) > cellLimit) {
        truncated = true;
        parser.abort();
        return;
      }
      if (data.length > columnLimit) truncated = true;
      rows.push(data.slice(0, columnLimit));
    },
  });
  return { rows, truncated };
}

self.onmessage = ({ data }: MessageEvent<{ text: string; delimiter: string; truncated: boolean }>) => {
  try { self.postMessage(parseDelimited(data.text, data.delimiter, data.truncated)); }
  catch { self.postMessage(null); }
};
