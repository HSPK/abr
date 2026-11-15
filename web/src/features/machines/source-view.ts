import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, GutterMarker, drawSelection, gutter, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, lineNumbers } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { markdown } from "@codemirror/lang-markdown";
import { yaml } from "@codemirror/lang-yaml";
import { classHighlighter } from "@lezer/highlight";
import type { OpenFile } from "./file-workspace.ts";

class GitMarker extends GutterMarker {
  constructor(readonly status: "added" | "modified" | "deleted") { super(); }
  toDOM() { const element = document.createElement("span"); element.className = `cm-git-marker cm-git-${this.status}`; return element; }
}
const markers = {
  added: new GitMarker("added"), modified: new GitMarker("modified"), deleted: new GitMarker("deleted"),
};
function language(path: string) {
  const name = path.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  const extension = name.includes(".") ? name.split(".").at(-1) : "";
  if (["ts", "tsx", "mts", "cts"].includes(extension ?? "")) return javascript({ typescript: true, jsx: extension === "tsx" });
  if (["js", "jsx", "mjs", "cjs"].includes(extension ?? "")) return javascript({ jsx: extension === "jsx" });
  if (["py", "pyw", "pyi"].includes(extension ?? "")) return python();
  if (["json", "jsonc", "jsonl"].includes(extension ?? "")) return json();
  if (["html", "htm", "svg", "xml"].includes(extension ?? "")) return html();
  if (["css", "scss", "less"].includes(extension ?? "")) return css();
  if (["md", "markdown", "mdx"].includes(extension ?? "")) return markdown();
  if (["yaml", "yml"].includes(extension ?? "")) return yaml();
  return [];
}

export function createSourceView(host: HTMLElement) {
  const lineNumberConfig = new Compartment(), gitConfig = new Compartment(), languageConfig = new Compartment();
  const view = new EditorView({
    parent: host,
    state: EditorState.create({ extensions: [
      EditorState.readOnly.of(true), EditorView.editable.of(true), drawSelection(), highlightSpecialChars(),
      highlightActiveLine(), highlightActiveLineGutter(), syntaxHighlighting(classHighlighter),
      lineNumberConfig.of(lineNumbers()), gitConfig.of([]), languageConfig.of([]),
      EditorView.cspNonce.of(document.querySelector<HTMLMetaElement>('meta[name="abr-style-nonce"]')?.content ?? ""),
      EditorView.contentAttributes.of({ "aria-label": "File source", tabindex: "0" }),
      EditorView.theme({
        "&": { height: "100%", backgroundColor: "var(--panel)", color: "var(--text)" },
        "&.cm-focused": { outline: "none" },
        ".cm-scroller": { overflow: "auto", fontFamily: '"IBM Plex Mono", monospace', fontSize: "12px", lineHeight: "1.65" },
        ".cm-content": { padding: "10px 0", userSelect: "text", cursor: "text" },
        ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--muted)", border: "none" },
        ".cm-lineNumbers .cm-gutterElement": { padding: "0 10px 0 8px" },
        ".cm-git-gutter": { width: "4px" },
        ".cm-git-gutter .cm-gutterElement": { width: "4px", padding: "0" },
        ".cm-git-marker": { display: "block", width: "3px", height: "100%" },
        ".cm-git-added": { backgroundColor: "light-dark(#1f883d, #73c991)" },
        ".cm-git-modified": { backgroundColor: "light-dark(#9a6700, #e2c08d)" },
        ".cm-git-deleted": { backgroundColor: "light-dark(#cf222e, #f48771)" },
        ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--surface)" },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
          backgroundColor: "light-dark(rgb(9 105 218 / .24), rgb(38 139 210 / .42)) !important",
        },
        ".tok-keyword, .tok-modifier": { color: "light-dark(#8250df, #c586c0)" },
        ".tok-string, .tok-regexp": { color: "light-dark(#0a7f3f, #ce9178)" },
        ".tok-number, .tok-bool, .tok-null": { color: "light-dark(#0550ae, #b5cea8)" },
        ".tok-comment": { color: "light-dark(#6e7781, #6a9955)", fontStyle: "italic" },
        ".tok-variableName.tok-definition, .tok-function": { color: "light-dark(#8250df, #dcdcaa)" },
        ".tok-typeName, .tok-className": { color: "light-dark(#953800, #4ec9b0)" },
        ".tok-propertyName": { color: "light-dark(#0550ae, #9cdcfe)" },
        ".tok-tagName": { color: "light-dark(#cf222e, #569cd6)" },
        ".tok-attributeName": { color: "light-dark(#953800, #9cdcfe)" },
        ".tok-heading, .tok-link": { color: "light-dark(#0550ae, #569cd6)" },
        ".tok-emphasis": { fontStyle: "italic" },
        ".tok-strong": { fontWeight: "600" },
      }),
    ] }),
  });
  return {
    update(file: OpenFile) {
      const statuses = new Map<number, "added" | "modified" | "deleted">();
      for (const range of file.gitLines ?? []) for (let line = range.start; line <= range.end; line++) statuses.set(line, range.status);
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: file.content },
        effects: [
          lineNumberConfig.reconfigure(lineNumbers({ formatNumber: value => String(value + file.startLine - 1) })),
          gitConfig.reconfigure(gutter({
            class: "cm-git-gutter",
            lineMarker: (_view, line) => markers[statuses.get(_view.state.doc.lineAt(line.from).number + file.startLine - 1)!] ?? null,
          })),
          languageConfig.reconfigure(language(file.path)),
        ] });
      if (file.targetLine) {
        const number = file.targetLine - file.startLine + 1;
        if (number >= 1 && number <= view.state.doc.lines) {
          const line = view.state.doc.line(number), at = Math.min(line.to, line.from + (file.column ?? 1) - 1);
          view.dispatch({ selection: EditorSelection.cursor(at), effects: EditorView.scrollIntoView(at, { y: "center" }) });
        }
      } else view.scrollDOM.scrollTop = 0;
    },
    destroy() { view.destroy(); },
  };
}
