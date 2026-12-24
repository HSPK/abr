import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { closeHistory } from "prosemirror-history";
import { Fragment, Slice, type Node, type Schema } from "prosemirror-model";
import { EditorState, type Selection, type Transaction } from "prosemirror-state";
import type { EditorView, NodeViewConstructor } from "prosemirror-view";
import { binaryBytes, type ImageAttachment } from "../../../../extensions/copilot/image-input.mjs";
import { Button, Icon } from "../../components/index.ts";

const reference = (index: number) => `abr-image:${index + 1}`;
function imageNode(schema: Schema, attachment: ImageAttachment, index: number) {
  return schema.nodes.image.create({ src: reference(index), alt: attachment.name || "Issue image", attachment });
}

// Keep the bytes on the editor node so moving, deleting and undoing an image are one edit.
export function loadIssueImages(doc: Node, images: ImageAttachment[]) {
  const tr = EditorState.create({ doc }).tr;
  const unused = new Set(images.keys());
  doc.descendants((node, pos) => {
    if (node.type.name !== "image") return;
    const index = Number(/^abr-image:([1-9]\d*)$/.exec(node.attrs.src)?.[1]) - 1;
    if (!images[index]) return;
    unused.delete(index);
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, attachment: images[index] });
  });
  // Older issues stored only an attachment list. Display it without dirtying the issue on open.
  if (unused.size) {
    const paragraphs = [...unused].map(index => doc.type.schema.nodes.paragraph.create(null,
      imageNode(doc.type.schema, images[index], index)));
    const empty = doc.childCount === 1 && doc.firstChild?.type.name === "paragraph" && !doc.firstChild.content.size;
    tr.replaceWith(empty ? 0 : doc.content.size, doc.content.size, paragraphs);
  }
  return tr.doc;
}

// A text edit cannot change attachment order. Reuse only a previously normalized
// document's list, falling back to a full scan for multi-step or attribute edits.
const attachments = new WeakMap<Node, ImageAttachment[] | undefined>();
function touchesImage(doc: Node, from: number, to: number) {
  let found = false;
  if (from < to) doc.nodesBetween(from, to, node => {
    if (node.attrs.attachment) found = true;
    return !found;
  });
  return found;
}

export function syncIssueImages(tr: Transaction) {
  if (tr.steps.length === 1 && attachments.has(tr.before)) {
    let mapped = false, changed = false;
    tr.mapping.maps[0].forEach((from, to, start, end) => {
      mapped = true;
      changed ||= touchesImage(tr.before, from, to) || touchesImage(tr.doc, start, end);
    });
    if (mapped && !changed) {
      const images = attachments.get(tr.before);
      attachments.set(tr.doc, images);
      return images;
    }
  }
  const images: ImageAttachment[] = [];
  const indexes = new Map<ImageAttachment, number>();
  tr.doc.descendants((node, pos) => {
    const image: ImageAttachment | undefined = node.attrs.attachment;
    if (!image) return;
    let index = indexes.get(image);
    if (index === undefined) {
      index = images.length;
      indexes.set(image, index);
      images.push(image);
    }
    const src = reference(index);
    if (src !== node.attrs.src) tr.setNodeAttribute(pos, "src", src);
  });
  // Formatting and multi-step edits can require a scan without changing the list.
  const previous = attachments.get(tr.before);
  const unchanged = previous?.length === images.length && images.every((image, index) => image === previous[index]);
  const result = unchanged ? previous : images.length ? images : undefined;
  attachments.set(tr.doc, result);
  return result;
}

export function insertIssueImages(view: EditorView, selection: Selection, images: ImageAttachment[], offset: number) {
  const { state } = view;
  const content = images.map((image, i) => imageNode(state.schema, image, offset + i));
  const tr = closeHistory(state.tr).setSelection(selection).replaceSelection(new Slice(Fragment.fromArray(content), 0, 0));
  view.dispatch(tr.scrollIntoView());
}

export const issueImageView: NodeViewConstructor = (node, view, getPos) => {
  const dom = document.createElement("span");
  const image: ImageAttachment | undefined = node.attrs.attachment;
  if (!image) {
    dom.textContent = node.attrs.alt || "Image";
    return { dom };
  }
  dom.className = "issue-inline-image";
  const [src, setSrc] = createSignal<string>(node.attrs.src);
  const [alt, setAlt] = createSignal<string>(node.attrs.alt);
  const url = URL.createObjectURL(new Blob([binaryBytes(atob(image.data))], { type: image.mimeType }));
  const dispose = render(() => <span>
    <a href={url} target="_blank" rel="noopener noreferrer" draggable={false}>
      <img src={url} alt={alt() || image.name || "Issue image"} draggable={false} />
    </a>
    <Button class="button icon-button" aria-label={`Remove image ${src().slice("abr-image:".length)}`}
      onClick={event => {
        event.preventDefault();
        const pos = getPos();
        if (!view.editable || pos === undefined) return;
        view.dispatch(closeHistory(view.state.tr).delete(pos, pos + node.nodeSize).scrollIntoView());
        view.focus();
      }}><Icon name="close" /></Button>
  </span>, dom);
  return {
    dom,
    update(next) {
      if (next.attrs.attachment !== image) return false;
      setSrc(next.attrs.src);
      setAlt(next.attrs.alt);
      return true;
    },
    stopEvent: event => event.type === "click" || (event.target instanceof Element && !!event.target.closest("button")),
    destroy() { dispose(); URL.revokeObjectURL(url); },
  };
};
