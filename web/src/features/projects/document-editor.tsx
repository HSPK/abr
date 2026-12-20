import { createEffect, onCleanup, onMount } from "solid-js";
import { baseKeymap, chainCommands, toggleMark } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { defaultMarkdownParser, defaultMarkdownSerializer, MarkdownSerializer, schema } from "prosemirror-markdown";
import { Slice } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem } from "prosemirror-schema-list";
import { EditorState, Selection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import "prosemirror-view/style/prosemirror.css";
import { sanitizeMarkdownFragment, secureMarkdownLinks } from "../../shared/markdown-fragment.ts";
import type { DocumentDraft } from "./document-draft.ts";

const serializer = new MarkdownSerializer({
  ...defaultMarkdownSerializer.nodes,
  bullet_list(state, node) { state.renderList(node, "  ", () => "- "); },
}, defaultMarkdownSerializer.marks);

export function canEditFormatted(source: string) {
  // Keep source editing for GFM extensions and anything that wouldn't round-trip.
  if (/~~|^\s*\|.*\||<[/!a-z]|!\[/im.test(source)) return false;
  return serializer.serialize(defaultMarkdownParser.parse(source)) === source;
}

const { nodes, marks } = schema;
function stateFor(markdown: string) {
  return EditorState.create({
    doc: defaultMarkdownParser.parse(markdown),
    plugins: [
      history(),
      inputRules({ rules: [
        textblockTypeInputRule(/^(#{1,6})\s$/, nodes.heading, match => ({ level: match[1].length })),
        textblockTypeInputRule(/^```$/, nodes.code_block),
        wrappingInputRule(/^\s*[-+*]\s$/, nodes.bullet_list, { tight: true }),
        wrappingInputRule(/^(\d+)\.\s$/, nodes.ordered_list, match => ({ order: Number(match[1]), tight: true })),
        wrappingInputRule(/^\s*>\s$/, nodes.blockquote),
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

export interface BodyProps {
  draft: DocumentDraft;
  focus(callback: () => void): void;
  locked: boolean;
}

export function FormattedBody(props: BodyProps & { showSource(): void }) {
  let host!: HTMLDivElement;
  const draft = props.draft;
  onMount(() => {
    let source = draft.value().markdown;
    const editor = new EditorView({ mount: host }, {
      state: stateFor(source),
      attributes: state => ({
        class: "project-markdown", role: "textbox", "aria-label": "Document body", "aria-multiline": "true",
        "data-empty": String(state.doc.childCount === 1 && state.doc.firstChild?.type === nodes.paragraph && !state.doc.firstChild.content.size),
      }),
      nodeViews: {
        image(node) {
          const dom = document.createElement("span");
          dom.textContent = node.attrs.alt || "Image";
          return { dom };
        },
      },
      markViews: {
        link(mark) {
          const fragment = document.createDocumentFragment();
          const anchor = document.createElement("a");
          anchor.setAttribute("href", mark.attrs.href);
          fragment.append(anchor);
          secureMarkdownLinks(fragment);
          return { dom: fragment.contains(anchor) ? anchor : document.createElement("span") };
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
        if (!text || data?.getData("text/html") || view.state.selection.$from.parent.type.spec.code || !canEditFormatted(text)) return false;
        view.dispatch(view.state.tr.replaceSelection(Slice.maxOpen(defaultMarkdownParser.parse(text).content)).scrollIntoView());
        return true;
      },
      dispatchTransaction(transaction) {
        const previous = editor.state.doc;
        editor.updateState(editor.state.apply(transaction));
        if (previous.eq(editor.state.doc)) return;
        source = serializer.serialize(editor.state.doc);
        draft.edit({ markdown: source }, editor.composing);
      },
      handleDOMEvents: {
        compositionend() { draft.edit({ markdown: source }, false); },
      },
    });
    props.focus(() => {
      editor.dispatch(editor.state.tr.setSelection(Selection.atStart(editor.state.doc)).scrollIntoView());
      editor.focus();
    });
    createEffect(() => {
      const next = draft.value().markdown;
      if (next === source) return;
      if (!canEditFormatted(next)) { props.showSource(); return; }
      source = next;
      editor.updateState(stateFor(source));
    });
    createEffect(() => {
      const locked = props.locked;
      editor.setProps({ editable: () => !locked });
    });
    onCleanup(() => editor.destroy());
  });
  return <div ref={host} />;
}
