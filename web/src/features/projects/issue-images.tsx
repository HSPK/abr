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
    const index = images.findIndex((_, i) => reference(i) === node.attrs.src);
    if (index < 0) return;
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

export function syncIssueImages(tr: Transaction) {
  const images: ImageAttachment[] = [];
  tr.doc.descendants((node, pos) => {
    const image: ImageAttachment | undefined = node.attrs.attachment;
    if (!image) return;
    if (!images.includes(image)) images.push(image);
    const src = reference(images.indexOf(image));
    if (src !== node.attrs.src) tr.setNodeAttribute(pos, "src", src);
  });
  return images.length ? images : undefined;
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
  const url = URL.createObjectURL(new Blob([binaryBytes(atob(image.data))], { type: image.mimeType }));
  const dispose = render(() => <span>
    <a href={url} target="_blank" rel="noopener noreferrer" draggable={false}>
      <img src={url} alt={node.attrs.alt || image.name || "Issue image"} draggable={false} />
    </a>
    <Button class="button icon-button" aria-label={`Remove image ${node.attrs.src.slice("abr-image:".length)}`}
      title="Remove image" onClick={event => {
        event.preventDefault();
        const pos = getPos();
        if (!view.editable || pos === undefined) return;
        view.dispatch(closeHistory(view.state.tr).delete(pos, pos + node.nodeSize).scrollIntoView());
        view.focus();
      }}><Icon name="close" /></Button>
  </span>, dom);
  return {
    dom,
    stopEvent: event => event.type === "click" || (event.target instanceof Element && !!event.target.closest("button")),
    destroy() { dispose(); URL.revokeObjectURL(url); },
  };
};
