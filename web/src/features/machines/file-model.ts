import type { GitStatusEntry, WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { audioMimeType, videoMimeType } from "../../../../src/protocol/local-report-protocol.ts";
export type Directory = Extract<WorkspaceReply, { operation: "directory" }>;
export type FileEntry = Directory["entries"][number];
export function fileTransferUrl(machineId: string, operation: "download" | "video" | "audio", file: { path: string; root: string; revision: string }) {
  const query = new URLSearchParams({ path: file.path, root: file.root, revision: file.revision });
  return `/api/machines/${encodeURIComponent(machineId)}/${operation}?${query}`;
}
const pathSeparator = (path: string) => /^(?:[a-z]:\\|\\\\)/i.test(path) ? "\\" : "/";
export function fileName(path: string) {
  return path.slice(path.lastIndexOf(pathSeparator(path)) + 1);
}
export function relativeFilePath(root: string, path: string) {
  const separator = pathSeparator(root);
  const prefix = root.endsWith(separator) ? root : root + separator;
  return root && path.length > prefix.length && path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
}
export function fileTreeStatus(root: string, entries: readonly GitStatusEntry[]) {
  const values = new Map<string, string>(), folders = new Map<string, "U" | "M">(), separator = pathSeparator(root);
  for (const entry of entries) {
    const relative = relativeFilePath(root, entry.path);
    if (!relative) continue;
    values.set(entry.path, entry.untracked ? "U" : entry.status);
    const mark = !entry.conflicted && (entry.untracked || entry.status === "A") ? "U" : "M";
    const start = entry.path.length - relative.length;
    for (let i = entry.path.lastIndexOf(separator); i >= start; i = entry.path.lastIndexOf(separator, i - 1)) {
      const directory = entry.path.slice(0, i);
      const previous = folders.get(directory);
      if (previous === mark || previous === "M") break;
      folders.set(directory, mark);
    }
  }
  for (const [path, status] of folders) values.set(path, status);
  return values;
}
const languages: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript", mts: "TypeScript", cts: "TypeScript",
  js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
  py: "Python", pyw: "Python", pyi: "Python", json: "JSON", jsonc: "JSON", jsonl: "JSONL",
  ndjson: "JSONL", pdf: "PDF", csv: "CSV", tsv: "TSV", xlsx: "Excel",
  rds: "RDS", ipynb: "Notebook", docx: "Word", pptx: "PowerPoint",
  avif: "AVIF", bmp: "BMP", heic: "HEIC", heif: "HEIF", tif: "TIFF", tiff: "TIFF",
  zip: "ZIP", tar: "TAR", gz: "Gzip", tgz: "TAR", "7z": "7-Zip",
  html: "HTML", htm: "HTML", svg: "SVG", xml: "XML", css: "CSS", scss: "SCSS", less: "Less",
  md: "Markdown", markdown: "Markdown", mdx: "MDX", yaml: "YAML", yml: "YAML",
  sh: "Shell", bash: "Shell", zsh: "Shell", ps1: "PowerShell", go: "Go", rs: "Rust",
  c: "C", h: "C", cc: "C++", cpp: "C++", hpp: "C++", cs: "C#", java: "Java", kt: "Kotlin",
  rb: "Ruby", php: "PHP", sql: "SQL", toml: "TOML", ini: "INI", diff: "Diff", patch: "Diff",
  png: "PNG", jpg: "JPEG", jpeg: "JPEG", gif: "GIF", webp: "WebP", ico: "ICO",
};
export function fileLanguage(path: string, binary = false) {
  if (videoMimeType(path)) return "Video";
  if (audioMimeType(path)) return "Audio";
  const name = path.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  if (name === "dockerfile") return "Dockerfile";
  if (name === "makefile" || name === "gnumakefile") return "Makefile";
  return languages[name.split(".").at(-1) ?? ""] ?? (binary ? "Binary" : "Plain text");
}
export function fileLineCount(content: string) {
  if (!content) return 0;
  let count = 1;
  for (let index = 0; index < content.length; index++)
    if (content[index] === "\n" || content[index] === "\r" && content[index + 1] !== "\n") count++;
  return count;
}
export function fileSize(bytes: number | null) {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const unit = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${["B", "KiB", "MiB", "GiB"][unit]}`;
}
