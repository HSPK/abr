import { markdownHtml } from "../../shared/markdown-fragment.ts";

function text(value: unknown) {
  return typeof value === "string" ? value : Array.isArray(value) ? value.filter(item => typeof item === "string").join("") : "";
}

function code(source: string) {
  return `<pre><code>${source.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</code></pre>`;
}

interface Output {
  text?: unknown;
  traceback?: string[];
  data?: Record<string, unknown>;
}

function output(item: Output) {
  const data = item.data ?? {};
  for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
    const bytes = text(data[mime]).replace(/\s/g, "");
    if (bytes && /^[\w+/]+=*$/.test(bytes)) return `<img alt="Notebook output" src="data:${mime};base64,${bytes}">`;
  }
  if (data["text/html"]) return text(data["text/html"]);
  if (data["text/markdown"]) return markdownHtml(text(data["text/markdown"]));
  const result = text(item.text) || item.traceback?.join("\n") || text(data["text/plain"]);
  return result ? code(result.replace(/\x1b\[[0-9;]*m/g, "")) : "";
}

export function notebookHtml(bytes: Uint8Array) {
  const notebook = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!Array.isArray(notebook?.cells) || notebook.cells.length > 1000) throw new Error("Invalid notebook");
  let html = "";
  for (const cell of notebook.cells) {
    const source = text(cell.source);
    if (cell.cell_type === "markdown" && source.length > 256 * 1024) throw new Error("Markdown cell too large");
    const body = cell.cell_type === "markdown" ? markdownHtml(source) : code(source);
    const results = Array.isArray(cell.outputs) ? cell.outputs.map(output).join("") : "";
    html += `<section>${body}${results}</section>`;
    if (html.length > 24 * 1024 * 1024) throw new Error("Notebook output too large");
  }
  return html;
}
