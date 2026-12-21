import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, GutterMarker, gutter, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { closeSearchPanel, highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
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
import { gitLineStatus } from "./git-line-status.ts";
import { diffHighlight } from "./diff-highlight.ts";
import { sourceFind } from "./source-find.ts";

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
  if (extension === "diff" || extension === "patch") return diffHighlight;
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

export function createSourceView(host: HTMLElement, mode: "source" | "diff" = "source") {
  const lineNumberConfig = new Compartment(), gitConfig = new Compartment(), languageConfig = new Compartment();
  const view = new EditorView({
    parent: host,
    state: EditorState.create({ extensions: [
      EditorState.readOnly.of(true), EditorView.editable.of(true), highlightSpecialChars(),
      search({ top: true, literal: true, createPanel: sourceFind }), keymap.of(searchKeymap),
      highlightSelectionMatches({ minSelectionLength: 1, maxMatches: 200 }),
      highlightActiveLine(), highlightActiveLineGutter(), syntaxHighlighting(classHighlighter),
      mode === "diff" ? diffHighlight : [],
      lineNumberConfig.of(lineNumbers()), gitConfig.of([]), languageConfig.of([]),
      EditorView.cspNonce.of(document.querySelector<HTMLMetaElement>('meta[name="abr-style-nonce"]')?.content ?? ""),
      EditorView.contentAttributes.of({ "aria-label": mode === "diff" ? "Git diff" : "File source", tabindex: "0" }),
      EditorView.theme({
        "&": { height: "100%", backgroundColor: "var(--panel)", color: "var(--text)" },
        "&.cm-focused": { outline: "none" },
        ".cm-scroller": { overflow: "auto", overscrollBehavior: "none", fontFamily: '"IBM Plex Mono", monospace', fontSize: "12px", lineHeight: "1.65" },
        ".cm-content": { padding: "10px 0", userSelect: "text", cursor: "text" },
        ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--muted)", border: "none" },
        ".cm-lineNumbers .cm-gutterElement": { padding: "0 10px 0 8px" },
        ".cm-git-gutter": { width: "4px" },
        ".cm-git-gutter .cm-gutterElement": { width: "4px", padding: "0" },
        ".cm-git-marker": { display: "block", width: "3px", height: "100%" },
        ".cm-git-added": { backgroundColor: "light-dark(#1f883d, #73c991)" },
        ".cm-git-modified": { backgroundColor: "light-dark(#9a6700, #e2c08d)" },
        ".cm-git-deleted": { backgroundColor: "light-dark(#cf222e, #f48771)" },
        ".cm-line.cm-diff-added": { backgroundColor: "light-dark(#2bba4b26, #39914b30)" },
        ".cm-line.cm-diff-deleted": { backgroundColor: "light-dark(#f5645826, #bd3b4730)" },
        ".cm-line.cm-diff-hunk": { color: "light-dark(#0550ae, #79c0ff)", backgroundColor: "light-dark(#84bfff25, #4082bd25)" },
        ".cm-diff-hunk span": { color: "inherit" },
        ".cm-diff-added .cm-diff-sign": { color: "light-dark(#116329, #aff5b4)" },
        ".cm-diff-deleted .cm-diff-sign": { color: "light-dark(#82071e, #ffdcd7)" },
        ".cm-activeLine": { backgroundColor: "transparent", boxShadow: "inset 0 0 0 1px var(--line)" },
        ".cm-activeLineGutter": { backgroundColor: "var(--surface)" },
        ".cm-content::selection, .cm-content ::selection": {
          backgroundColor: "light-dark(#007acc40, #4080c060)", color: "currentColor",
        },
        ".cm-selectionMatch": { backgroundColor: "light-dark(#007acc22, #add6ff20)", outline: "1px solid light-dark(#007acc50, #add6ff48)" },
        ".cm-searchMatch": { backgroundColor: "light-dark(#edc55270, #d1861670)" },
        ".cm-searchMatch-selected": { backgroundColor: "light-dark(#ea931c99, #c5742399)", outline: "1px solid light-dark(#a45000, #ffae56)" },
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
  let previous: OpenFile | undefined;
  const workspace = host.closest<HTMLElement>(".vscode-files, #session-tools-panel");
  function findFromExplorer(event: KeyboardEvent) {
    if (event.defaultPrevented || (event.key.toLowerCase() !== "f" && event.code !== "KeyF") || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey
      || !host.getClientRects().length || event.target instanceof Element && !host.contains(event.target) && event.target.closest("input, textarea, [contenteditable=true]")) return;
    event.preventDefault(); openSearchPanel(view);
  }
  workspace?.addEventListener("keydown", findFromExplorer);
  return {
    find() { openSearchPanel(view); },
    update(file: OpenFile) {
      const sameFile = previous?.path === file.path && previous.startLine === file.startLine;
      const targetChanged = !sameFile || previous?.targetLine !== file.targetLine || previous?.column !== file.column;
      if (!sameFile) closeSearchPanel(view);
      const contentChanged = previous?.content !== file.content;
      const text = contentChanged ? view.state.toText(file.content) : undefined;
      const scroll = sameFile && !targetChanged ? view.scrollSnapshot() : undefined;
      const ranges = file.gitLines ?? [];
      view.dispatch({
        ...(text ? {
          changes: { from: 0, to: view.state.doc.length, insert: text },
          selection: sameFile ? EditorSelection.create(view.state.selection.ranges.map(range =>
            EditorSelection.range(Math.min(range.anchor, text.length), Math.min(range.head, text.length))),
          view.state.selection.mainIndex) : EditorSelection.cursor(0),
        } : !sameFile ? { selection: EditorSelection.cursor(0) } : {}),
        effects: [
          ...(scroll ? [scroll] : []),
          lineNumberConfig.reconfigure(lineNumbers({ formatNumber: value => String(value + file.startLine - 1) })),
          gitConfig.reconfigure(gutter({
            class: "cm-git-gutter",
            lineMarker: (_view, line) => markers[gitLineStatus(ranges, _view.state.doc.lineAt(line.from).number + file.startLine - 1)!] ?? null,
          })),
          ...(!sameFile ? [languageConfig.reconfigure(language(file.path))] : []),
        ] });
      previous = file;
      if (file.targetLine && targetChanged) {
        const number = file.targetLine - file.startLine + 1;
        if (number >= 1 && number <= view.state.doc.lines) {
          const line = view.state.doc.line(number), at = Math.min(line.to, line.from + (file.column ?? 1) - 1);
          view.dispatch({ selection: EditorSelection.cursor(at), effects: EditorView.scrollIntoView(at, { y: "center" }) });
        }
      } else if (!sameFile) view.scrollDOM.scrollTop = 0;
    },
    destroy() { workspace?.removeEventListener("keydown", findFromExplorer); view.destroy(); },
  };
}
