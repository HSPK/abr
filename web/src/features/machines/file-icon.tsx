import { Show, createMemo } from "solid-js";
import { fileLanguage, fileName } from "./file-model.ts";
import "./file-icon.css";

type Tone = "blue" | "gold" | "green" | "orange" | "purple" | "muted";
const badges = new Map<string, [string, Tone]>([
  ["TypeScript", ["TS", "blue"]], ["JavaScript", ["JS", "gold"]], ["Python", ["Py", "blue"]],
  ["Go", ["Go", "blue"]], ["Rust", ["Rs", "orange"]], ["Ruby", ["Rb", "orange"]],
  ["C", ["C", "blue"]], ["C++", ["C++", "blue"]], ["C#", ["C#", "purple"]],
  ["Java", ["J", "orange"]], ["Kotlin", ["Kt", "purple"]], ["PHP", ["php", "purple"]],
  ["HTML", ["<>", "orange"]], ["XML", ["<>", "gold"]], ["CSS", ["#", "blue"]],
  ["SCSS", ["#", "purple"]], ["Less", ["#", "purple"]], ["JSON", ["{}", "gold"]],
  ["YAML", ["Y", "purple"]], ["TOML", ["T", "orange"]], ["INI", ["ini", "muted"]],
  ["Shell", [">_", "green"]], ["PowerShell", [">_", "blue"]], ["SQL", ["DB", "purple"]],
  ["Dockerfile", ["D", "blue"]], ["Makefile", ["Mk", "orange"]], ["Diff", ["+−", "green"]],
  ["Word", ["W", "blue"]], ["PowerPoint", ["P", "orange"]], ["Notebook", ["Nb", "orange"]], ["RDS", ["R", "blue"]],
]);
const shapes = {
  file: "M3 1.5h6l4 4v9H3z M9 1.5v4h4",
  image: "M1.5 2.5h13v11h-13z M2 12l4-4 3 3 2-2 3 3 M10 6h.1",
  video: "M1.5 3h13v10h-13z M6.5 5.5l4 2.5-4 2.5z",
  audio: "M6 11V4l7-2v7 M6 11c0 3-5 4-5 1s5-4 5-1z M13 9c0 3-5 4-5 1s5-4 5-1z",
  markdown: "M1 12V4l3.5 4L8 4v8 M12.5 4v8m-2.5-3 2.5 3 2.5-3",
  archive: "M2 2h12v3H2z M3 5v9h10V5 M6 8h4",
  lock: "M3 7h10v7H3z M5 7V5a3 3 0 0 1 6 0v2",
  config: "M2 4h3m4 0h5M2 11h6m4 0h2 M5 2v4h4V2z M8 9v4h4V9z",
};
function glyph(path: string): { tone: Tone; shape?: keyof typeof shapes; text?: string } {
  const name = fileName(path).toLowerCase();
  if (/^(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|\.lock$/.test(name)) return { shape: "lock", tone: "gold" };
  if (/^(?:\.env(?:\.|$)|\.git(?:ignore|attributes|modules)$|\.editorconfig$)/.test(name)) return { shape: "config", tone: "muted" };
  if (/\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar)$/.test(name)) return { shape: "archive", tone: "orange" };
  const language = fileLanguage(path), badge = badges.get(language);
  if (badge) return { text: badge[0], tone: badge[1] };
  if (language === "Markdown" || language === "MDX") return { shape: "markdown", tone: "blue" };
  if (language === "Video") return { shape: "video", tone: "purple" };
  if (language === "Audio") return { shape: "audio", tone: "purple" };
  if (["PNG", "JPEG", "GIF", "WebP", "ICO", "SVG", "AVIF", "BMP", "HEIC", "HEIF", "TIFF"].includes(language)) return { shape: "image", tone: "green" };
  return { shape: "file", tone: "muted" };
}

export function FileIcon(props: { path: string }) {
  const icon = createMemo(() => glyph(props.path));
  return <svg class="file-type-icon" data-tone={icon().tone} viewBox="0 0 16 16" aria-hidden="true">
    <rect x="1" y="1" width="14" height="14" fill="currentColor" opacity=".14" />
    <Show when={icon().text} fallback={<path d={shapes[icon().shape ?? "file"]} transform="translate(2 2) scale(.75)"
      fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />}>{text =>
      <text x="8" y="11" text-anchor="middle" fill="currentColor"
        textLength={text().length > 2 ? 13 : undefined} lengthAdjust="spacingAndGlyphs">{text()}</text>
    }</Show>
  </svg>;
}
