import { Decoration, ViewPlugin, type EditorView, type DecorationSet } from "@codemirror/view";

const sign = Decoration.mark({ class: "cm-diff-sign" });

function decorate(view: EditorView) {
  const ranges = [];
  let previous = -1;
  for (const visible of view.visibleRanges) {
    for (let position = visible.from; position <= visible.to;) {
      const line = view.state.doc.lineAt(position), text = line.text;
      if (line.from > previous) {
        const kind = text.startsWith("@@") ? "hunk" : text.startsWith("+") ? "added" : text.startsWith("-") ? "deleted" : "";
        if (kind) ranges.push(Decoration.line({ class: `cm-diff-${kind}` }).range(line.from));
        if (kind === "added" || kind === "deleted") ranges.push(sign.range(line.from, line.from + 1));
        previous = line.from;
      }
      if (line.to >= visible.to) break;
      position = line.to + 1;
    }
  }
  return Decoration.set(ranges);
}
export const diffHighlight = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = decorate(view); }
  update(update: import("@codemirror/view").ViewUpdate) {
    if (update.docChanged || update.viewportChanged) this.decorations = decorate(update.view);
  }
}, { decorations: value => value.decorations });
