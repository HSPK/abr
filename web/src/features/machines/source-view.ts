import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, lineNumbers } from "@codemirror/view";
import type { OpenFile } from "./file-workspace.ts";

export function createSourceView(host: HTMLElement) {
  const gutter = new Compartment();
  const view = new EditorView({
    parent: host,
    state: EditorState.create({ extensions: [
      EditorState.readOnly.of(true), EditorView.editable.of(false), drawSelection(), highlightSpecialChars(),
      highlightActiveLine(), highlightActiveLineGutter(), gutter.of(lineNumbers()),
      EditorView.cspNonce.of(document.querySelector<HTMLMetaElement>('meta[name="abr-style-nonce"]')?.content ?? ""),
      EditorView.contentAttributes.of({ "aria-label": "File source", tabindex: "0" }),
      EditorView.theme({
        "&": { height: "100%", backgroundColor: "var(--panel)", color: "var(--text)" },
        "&.cm-focused": { outline: "none" },
        ".cm-scroller": { overflow: "auto", fontFamily: '"IBM Plex Mono", monospace', fontSize: "12px", lineHeight: "1.65" },
        ".cm-content": { padding: "10px 0" },
        ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--muted)", border: "none" },
        ".cm-lineNumbers .cm-gutterElement": { padding: "0 10px 0 8px" },
        ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--surface)" },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { backgroundColor: "var(--selected-message)" },
      }),
    ] }),
  });
  return {
    update(file: OpenFile) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: file.content },
        effects: gutter.reconfigure(lineNumbers({ formatNumber: value => String(value + file.startLine - 1) })) });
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
