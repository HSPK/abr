import { createEffect, onCleanup, onMount } from "solid-js";
import MarkdownIt from "markdown-it";
import { marked } from "marked";
import { baseKeymap, chainCommands, toggleMark } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { defaultMarkdownParser, defaultMarkdownSerializer, MarkdownParser, MarkdownSerializer, schema } from "prosemirror-markdown";
import { Schema, Slice, type MarkType } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem } from "prosemirror-schema-list";
import { EditorState, Selection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import "prosemirror-view/style/prosemirror.css";
import type { ImageAttachment } from "../../../../extensions/copilot/image-input.mjs";
import { sanitizeMarkdownFragment, secureMarkdownLinks } from "../../shared/markdown-fragment.ts";
import { isImageFile } from "../composer/images.ts";
import { issueImageView, loadIssueImages, syncIssueImages } from "./issue-images.tsx";

export function renderProjectMarkdown(host: HTMLElement, source: string) {
  const fragment = sanitizeMarkdownFragment(marked.parse(source, { async: false, gfm: true, breaks: true }));
  secureMarkdownLinks(fragment);
  host.replaceChildren(fragment);
}

const markdownMarks = {
  ...defaultMarkdownSerializer.marks,
  strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
};
const cellSerializer = new MarkdownSerializer(defaultMarkdownSerializer.nodes, markdownMarks);
const serializer = new MarkdownSerializer({
  ...defaultMarkdownSerializer.nodes,
  bullet_list(state, node) { state.renderList(node, "  ", () => "- "); },
  table(state, node) {
    node.forEach((row, _, index) => {
      state.write("|");
      row.forEach(cell => {
        const paragraph = node.type.schema.nodes.paragraph.create(null, cell.content);
        const text = cellSerializer.serialize(node.type.schema.nodes.doc.create(null, paragraph));
        state.write(` ${text.replaceAll("|", "\\|")} |`);
      });
      state.ensureNewLine();
      if (!index) state.write(`|${" --- |".repeat(row.childCount)}\n`);
    });
    state.closeBlock(node);
  },
}, markdownMarks);

export function canEditFormatted(source: string) {
  // Keep source editing for GFM extensions and anything that wouldn't round-trip.
  if (/~~|^\s*\|.*\||<[/!a-z]|!\[/im.test(source)) return false;
  return serializer.serialize(defaultMarkdownParser.parse(source)) === source;
}

const issueSchema = new Schema({
  nodes: schema.spec.nodes.append({
    image: {
      ...schema.nodes.image.spec,
      attrs: { ...schema.nodes.image.spec.attrs, attachment: { default: null } },
      toDOM: node => ["span", node.attrs.alt || "Image"],
    },
    table: { group: "block", content: "row+", isolating: true, parseDOM: [{ tag: "table" }], toDOM: () => ["table", ["tbody", 0]] },
    row: { content: "(header | cell)+", parseDOM: [{ tag: "tr" }], toDOM: () => ["tr", 0] },
    header: { content: "(text | image)*", isolating: true, parseDOM: [{ tag: "th" }], toDOM: () => ["th", 0] },
    cell: { content: "(text | image)*", isolating: true, parseDOM: [{ tag: "td" }], toDOM: () => ["td", 0] },
  }),
  marks: schema.spec.marks.append({ strike: { parseDOM: [{ tag: "del" }], toDOM: () => ["del", 0] } }),
});
const tokenizer = new MarkdownIt("commonmark", { html: false }).enable(["table", "strikethrough"]);
const issueParser = new MarkdownParser(issueSchema, tokenizer, {
  ...defaultMarkdownParser.tokens, softbreak: { node: "hard_break" },
  table: { block: "table" }, thead: { ignore: true }, tbody: { ignore: true },
  tr: { block: "row" }, th: { block: "header" }, td: { block: "cell" }, s: { mark: "strike" },
});
function inlineRule(pattern: RegExp, mark: MarkType) {
  return new InputRule(pattern, (state, match, start, end) => {
    const text = match[1];
    return state.tr.insertText(text, start, end).addMark(start, start + text.length, mark.create()).removeStoredMark(mark);
  }, { inCodeMark: false });
}
function stateFor(markdown: string, parser: MarkdownParser, images?: ImageAttachment[]) {
  const { nodes, marks } = parser.schema;
  const doc = parser.parse(markdown);
  return EditorState.create({
    doc: images?.length ? loadIssueImages(doc, images) : doc,
    plugins: [
      history(),
      inputRules({ rules: [
        textblockTypeInputRule(/^(#{1,6})\s$/, nodes.heading, match => ({ level: match[1].length })),
        textblockTypeInputRule(/^```$/, nodes.code_block),
        wrappingInputRule(/^\s*[-+*]\s$/, nodes.bullet_list, { tight: true }),
        wrappingInputRule(/^(\d+)\.\s$/, nodes.ordered_list, match => ({ order: Number(match[1]), tight: true })),
        wrappingInputRule(/^\s*>\s$/, nodes.blockquote),
        inlineRule(/\*\*([^*\n]+)\*\*$/, marks.strong),
        inlineRule(/(?<!\*)\*([^*\n]+)\*$/, marks.em),
        inlineRule(/`([^`\n]+)`$/, marks.code),
        ...(marks.strike ? [inlineRule(/~~([^~\n]+)~~$/, marks.strike)] : []),
      ] }),
      keymap({
        "Mod-z": undo, "Mod-Shift-z": redo, "Mod-y": redo, Backspace: undoInputRule,
        "Mod-b": toggleMark(marks.strong), "Mod-i": toggleMark(marks.em), "Mod-e": toggleMark(marks.code),
        Enter: chainCommands(splitListItem(nodes.list_item), baseKeymap.Enter),
        Tab: sinkListItem(nodes.list_item), "Shift-Tab": liftListItem(nodes.list_item),
        "Shift-Enter": (state, dispatch) => {
          dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break.create()).scrollIntoView());
          return true;
        },
      }),
      keymap(baseKeymap),
    ],
  });
}

export function FormattedBody(props: {
  id?: string;
  label: string;
  placeholder: string;
  value: string;
  change(markdown: string, composing: boolean, images?: ImageAttachment[]): void;
  images?: ImageAttachment[];
  editorRef?(editor: EditorView): void;
  addImages?(files: File[], pos?: number): void;
  focus?(callback: () => void): void;
  showSource?(): void;
  locked: boolean;
}) {
  let host!: HTMLDivElement;
  onMount(() => {
    let source = props.value;
    let images = props.images;
    const parser = props.showSource ? defaultMarkdownParser : issueParser;
    function transfer(event: ClipboardEvent | DragEvent, data: DataTransfer | null) {
      const files = [...(data?.files ?? [])].filter(isImageFile);
      if (!props.addImages || !files.length) return false;
      event.preventDefault();
      const pos = event instanceof DragEvent ? editor.posAtCoords({ left: event.clientX, top: event.clientY })?.pos : undefined;
      props.addImages(files, pos);
      return true;
    }
    const editor = new EditorView({ mount: host }, {
      state: stateFor(source, parser, images),
      attributes: state => ({
        class: "project-markdown", role: "textbox", "aria-label": props.label, "aria-multiline": "true",
        "data-placeholder": props.placeholder,
        "data-empty": String(state.doc.childCount === 1 && state.doc.firstChild?.type === state.schema.nodes.paragraph && !state.doc.firstChild.content.size),
      }),
      nodeViews: { image: issueImageView },
      markViews: {
        link(mark) {
          const fragment = document.createDocumentFragment();
          const anchor = document.createElement("a");
          anchor.setAttribute("href", mark.attrs.href);
          fragment.append(anchor);
          secureMarkdownLinks(fragment);
          if (!fragment.contains(anchor)) return { dom: document.createElement("span") };
          // Editable links don't follow a normal click. Leave drag selections alone.
          anchor.addEventListener("click", event => {
            if (!anchor.isContentEditable || event.defaultPrevented || event.button !== 0 || !window.getSelection()?.isCollapsed) return;
            event.preventDefault();
            window.open(anchor.href, "_blank", "noopener,noreferrer");
          });
          return { dom: anchor };
        },
      },
      transformPastedHTML(html) {
        const container = document.createElement("div");
        container.append(sanitizeMarkdownFragment(html));
        return container.innerHTML;
      },
      handlePaste(view, event) {
        const data = event.clipboardData;
        const text = data?.getData("text/plain");
        if (!text || data?.getData("text/html") || view.state.selection.$from.parent.type.spec.code ||
            props.showSource && !canEditFormatted(text)) return false;
        const content = parser.parse(text).content;
        const slice = view.state.doc.textContent || view.state.doc.content.size > 2 ? Slice.maxOpen(content) : new Slice(content, 0, 0);
        view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
        return true;
      },
      dispatchTransaction(transaction) {
        const previous = editor.state.doc;
        const nextImages = props.addImages && transaction.docChanged ? syncIssueImages(transaction) : images;
        editor.updateState(editor.state.apply(transaction));
        if (previous.eq(editor.state.doc)) return;
        source = serializer.serialize(editor.state.doc);
        images = nextImages;
        props.change(source, editor.composing, images);
      },
      handleDOMEvents: {
        compositionend() { props.change(source, false, images); },
        paste: (_, event) => transfer(event, event.clipboardData),
        drop: (_, event) => transfer(event, event.dataTransfer),
      },
    });
    props.editorRef?.(editor);
    props.focus?.(() => {
      editor.dispatch(editor.state.tr.setSelection(Selection.atStart(editor.state.doc)).scrollIntoView());
      editor.focus();
    });
    createEffect(() => {
      const next = props.value;
      if (next === source && props.images === images) return;
      if (props.showSource && !canEditFormatted(next)) { props.showSource(); return; }
      source = next;
      images = props.images;
      editor.updateState(stateFor(source, parser, images));
    });
    createEffect(() => {
      const locked = props.locked;
      editor.setProps({ editable: () => !locked });
    });
    onCleanup(() => editor.destroy());
  });
  return <div ref={host} id={props.id} />;
}
