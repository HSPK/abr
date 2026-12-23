import { createEffect, onCleanup, onMount } from "solid-js";
import { Renderer } from "marked";
import { baseKeymap, chainCommands, toggleMark } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { defaultMarkdownSerializer, MarkdownSerializer, schema, type MarkdownSerializerState } from "prosemirror-markdown";
import { DOMParser, Schema, Slice, type MarkType, type Node } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem } from "prosemirror-schema-list";
import { EditorState, Selection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import "prosemirror-view/style/prosemirror.css";
import type { ImageAttachment } from "../../../../extensions/copilot/image-input.mjs";
import { transferImages } from "../../shared/image-transfer.ts";
import { markdownFragment, sanitizeMarkdownFragment, secureMarkdownLinks } from "../../shared/markdown-fragment.ts";
import { issueImageView, loadIssueImages, syncIssueImages } from "./issue-images.tsx";

function projectMarkdown(source: string, renderer = new Renderer()) {
  // Disabled checkbox inputs would otherwise be stripped along with their state.
  renderer.checkbox = ({ checked }) => checked ? "[x]" : "[ ]";
  return markdownFragment(source, { breaks: true, renderer }).fragment;
}

export function renderProjectMarkdown(host: HTMLElement, source: string) {
  const fragment = projectMarkdown(source);
  secureMarkdownLinks(fragment);
  host.replaceChildren(fragment);
}

const markdownMarks = {
  ...defaultMarkdownSerializer.marks,
  strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
};
const blockSerializer = new MarkdownSerializer(defaultMarkdownSerializer.nodes, markdownMarks);
// ProseMirror shares immutable blocks, table rows and cells across edits.
const blockMarkdown = new WeakMap<Node, string>();
function renderTextBlock(state: MarkdownSerializerState, node: Node, parent: Node, index: number) {
  const topLevel = parent.type === node.type.schema.topNodeType;
  // A lone text block changes on every edit, so there's nothing else to reuse.
  if (!node.childCount || (topLevel ? parent.childCount === 1 : node.type.name !== "paragraph")) {
    defaultMarkdownSerializer.nodes[node.type.name](state, node, parent, index);
    return;
  }
  let text = blockMarkdown.get(node);
  if (text === undefined) {
    text = blockSerializer.serialize(node.type.schema.topNodeType.create(null, node));
    blockMarkdown.set(node, text);
  }
  // Nested paragraphs need the outer list or quote delimiter on every line.
  if (topLevel || !text.includes("\n")) state.write(text);
  else state.text(text, false);
  state.closeBlock(node);
}
function tableRowMarkdown(row: Node) {
  const cached = blockMarkdown.get(row);
  if (cached !== undefined) return cached;
  const { paragraph, doc } = row.type.schema.nodes;
  let line = "|";
  row.forEach(cell => {
    let text = blockMarkdown.get(cell);
    if (text === undefined) {
      text = blockSerializer.serialize(doc.create(null, paragraph.create(null, cell.content))).replaceAll("|", "\\|");
      blockMarkdown.set(cell, text);
    }
    line += ` ${text} |`;
  });
  blockMarkdown.set(row, line);
  return line;
}
const serializer = new MarkdownSerializer({
  ...defaultMarkdownSerializer.nodes,
  paragraph: renderTextBlock,
  heading: renderTextBlock,
  code_block: renderTextBlock,
  bullet_list(state, node) { state.renderList(node, "  ", () => "- "); },
  table(state, node) {
    node.forEach((row, _, index) => {
      state.write(tableRowMarkdown(row));
      state.ensureNewLine();
      if (!index) state.write(`|${" --- |".repeat(row.childCount)}\n`);
    });
    state.closeBlock(node);
  },
}, markdownMarks);

function renderContainer(state: MarkdownSerializerState, node: Node, parent: Node, index: number) {
  // Nested blocks depend on outer delimiters, and adjacent lists of the same type need an extra newline.
  if (parent.type !== node.type.schema.topNodeType || parent.childCount === 1 ||
      (index > 0 && parent.child(index - 1).type === node.type)) {
    serializer.nodes[node.type.name](state, node, parent, index);
    return;
  }
  let text = blockMarkdown.get(node);
  if (text === undefined) {
    text = serializer.serialize(parent.type.create(null, node));
    blockMarkdown.set(node, text);
  }
  state.write(text);
  state.closeBlock(node);
}
const editSerializer = new MarkdownSerializer({
  ...serializer.nodes,
  bullet_list: renderContainer,
  ordered_list: renderContainer,
  blockquote: renderContainer,
  table: renderContainer,
}, markdownMarks);

export function parseFormatted(source: string) {
  // Keep source editing for GFM extensions and anything that wouldn't round-trip.
  if (/~~|^[^\S\r\n\u2028\u2029]*\|.*\||<[/!a-z]|!\[/im.test(source)) return;
  const doc = parseEditorMarkdown(source);
  return serializer.serialize(doc) === source ? doc : undefined;
}

const editorSchema = new Schema({
  nodes: schema.spec.nodes.update("paragraph", {
    ...schema.nodes.paragraph.spec, parseDOM: [{ tag: "p", preserveWhitespace: true }],
  }).append({
    image: {
      ...schema.nodes.image.spec,
      attrs: { ...schema.nodes.image.spec.attrs, attachment: { default: null } },
      parseDOM: [{ tag: "span[data-abr-image]", getAttrs: node => ({
        src: node.dataset.abrImage, alt: node.textContent, title: node.getAttribute("title"),
      }) }],
      toDOM: node => ["span", node.attrs.alt || "Image"],
    },
    table: { group: "block", content: "row+", isolating: true, parseDOM: [{ tag: "table" }], toDOM: () => ["table", ["tbody", 0]] },
    row: { content: "(header | cell)+", parseDOM: [{ tag: "tr" }], toDOM: () => ["tr", 0] },
    header: { content: "(text | image)*", isolating: true, parseDOM: [{ tag: "th" }], toDOM: () => ["th", 0] },
    cell: { content: "(text | image)*", isolating: true, parseDOM: [{ tag: "td" }], toDOM: () => ["td", 0] },
  }),
  marks: schema.spec.marks.append({ strike: { parseDOM: [{ tag: "del" }], toDOM: () => ["del", 0] } }),
});
const editorParser = DOMParser.fromSchema(editorSchema);

// Keep source-only metadata through the sanitized DOM without ever loading an image.
function parseEditorMarkdown(source: string) {
  const renderer = new Renderer();
  renderer.image = ({ href, text, title }) => {
    const span = document.createElement("span");
    span.dataset.abrImage = href;
    span.textContent = text;
    if (title) span.title = title;
    return span.outerHTML;
  };
  renderer.code = ({ text, lang }) => {
    const pre = document.createElement("pre");
    if (lang) pre.dataset.params = lang;
    pre.appendChild(document.createElement("code")).textContent = text;
    return pre.outerHTML;
  };
  renderer.list = function (token) {
    const html = Renderer.prototype.list.call(this, token);
    return token.loose ? html : html.replace(">", ' data-tight="true">');
  };
  renderer.html = ({ text }) => renderer.text({ type: "text", raw: text, text });
  return editorParser.parse(projectMarkdown(source, renderer));
}
function inlineRule(pattern: RegExp, mark: MarkType) {
  return new InputRule(pattern, (state, match, start, end) => {
    const text = match[1];
    return state.tr.insertText(text, start, end).addMark(start, start + text.length, mark.create()).removeStoredMark(mark);
  }, { inCodeMark: false });
}
// Only the plugin definitions are shared. Each EditorState initializes its own history and rules state.
const pluginsBySchema = new WeakMap<Schema, EditorState["plugins"]>();
function stateFor(doc: Node, images?: ImageAttachment[]) {
  const schema = doc.type.schema;
  let plugins = pluginsBySchema.get(schema);
  if (!plugins) {
    const { nodes, marks } = schema;
    plugins = [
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
        new InputRule(/(?<![!\\])\[[^\]\n]+\]\([^\s)]+\)$/, (state, match, start, end) => {
          const link = parseEditorMarkdown(match[0]).firstChild;
          if (!link?.firstChild?.marks.some(mark => mark.type === marks.link)) return null;
          return state.tr.replaceWith(start, end, link.content);
        }, { inCodeMark: false }),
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
    ];
    pluginsBySchema.set(schema, plugins);
  }
  return EditorState.create({
    doc: images?.length ? loadIssueImages(doc, images) : doc,
    plugins,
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
  submit?(): void;
  addImages?(files: File[], pos?: number): void;
  focus?(callback: () => void): void;
  document?: { initial: Node; parse: typeof parseFormatted; showSource(): void };
  locked: boolean;
}) {
  let host!: HTMLDivElement;
  onMount(() => {
    let source = props.value;
    let images = props.images;
    const initialLocked = props.locked;
    const documentMode = props.document;
    function transfer(event: ClipboardEvent | DragEvent, data: DataTransfer | null) {
      if (!props.addImages) return false;
      const files = transferImages(data);
      if (!files.length) return false;
      event.preventDefault();
      const pos = event instanceof DragEvent ? editor.posAtCoords({ left: event.clientX, top: event.clientY })?.pos : undefined;
      props.addImages(files, pos);
      return true;
    }
    const editor = new EditorView({ mount: host }, {
      state: stateFor(documentMode?.initial ?? parseEditorMarkdown(source), images),
      editable: () => !initialLocked,
      attributes: state => ({
        class: "project-markdown", role: "textbox", "aria-label": props.label, "aria-multiline": "true", autocomplete: "off",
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
      handleKeyDown(view, event) {
        if (!props.submit || event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.isComposing || view.composing) return false;
        props.submit();
        return true;
      },
      handlePaste(view, event) {
        const data = event.clipboardData;
        const text = data?.getData("text/plain");
        if (!text || data?.getData("text/html") || view.state.selection.$from.parent.type.spec.code) return false;
        const content = (documentMode ? parseFormatted(text) : parseEditorMarkdown(text))?.content;
        if (!content) return false;
        const slice = view.state.doc.content.size > 2 || view.state.doc.textContent ? Slice.maxOpen(content) : new Slice(content, 0, 0);
        view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
        return true;
      },
      dispatchTransaction(transaction) {
        const previous = editor.state.doc;
        const nextImages = props.addImages && transaction.docChanged ? syncIssueImages(transaction) : images;
        editor.updateState(editor.state.apply(transaction));
        const doc = editor.state.doc;
        if (previous.content.size === doc.content.size && previous.eq(doc)) return;
        source = editSerializer.serialize(doc);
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
      const doc = documentMode ? documentMode.parse(next) : parseEditorMarkdown(next);
      if (!doc) { documentMode?.showSource(); return; }
      source = next;
      images = props.images;
      editor.updateState(stateFor(doc, images));
    });
    createEffect(previous => {
      const locked = props.locked;
      if (locked !== previous) editor.setProps({ editable: () => !locked });
      return locked;
    }, initialLocked);
    onCleanup(() => editor.destroy());
  });
  return <div ref={host} id={props.id} />;
}
