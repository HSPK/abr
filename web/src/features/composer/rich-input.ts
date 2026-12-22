import { createEffect, onCleanup, untrack } from "solid-js";
import { imageToken, splitImageText } from "../../../../extensions/copilot/message-images.mjs";
import { imageView, isImageFile, type ImageDrafts } from "./images.ts";
import { ImagePreview } from "./image-preview.ts";
import type { WorkspaceLayout } from "../../app/workspace.ts";
import type { Draft } from "../../app/runtime-state.ts";
import "./rich-input.css";

type Image = typeof imageView.items[number] & { token: string };
type Edit = { present: Set<string>; caret: Node | null; boundaryOffset?: number; caretBase?: number };
export function dropImageDraftMarkers(drafts: Map<string, Draft>, key: string, names: string[],
  selectedId?: string, input?: HTMLTextAreaElement) {
  const sessionId = key.slice(0, key.lastIndexOf("\0"));
  for (const [candidate, draft] of drafts) if (candidate.slice(0, candidate.lastIndexOf("\0")) === sessionId) {
    for (const name of names) draft.text = draft.text.split(imageToken(name)).join("");
  }
  if (input && selectedId === sessionId) {
    const original = input.value;
    let text = original;
    for (const name of names) text = text.split(imageToken(name)).join("");
    if (text !== original) input.value = text;
  }
}
export class RichInput {
  private items: Image[] = [];
  private itemsById = new Map<string, Image>();
  private binding = "";
  private writing = false;
  private composing = false;
  private pendingRender = false;
  private editing = false;
  private readonly getValue: () => string;
  private readonly setValue: (text: string) => void;
  private readonly setRange: HTMLTextAreaElement["setSelectionRange"];
  private readonly nativeFocus: HTMLTextAreaElement["focus"];
  private lastValue = "";
  private lastEdit: Edit | undefined;
  private readonly mutations = new MutationObserver(() => { this.lastEdit = undefined; });
  private preview: ImagePreview;
  constructor(private input: HTMLTextAreaElement, private editor: HTMLElement, private images: ImageDrafts,
    private layout: WorkspaceLayout, private notify: (message: string) => void) {
    this.preview = new ImagePreview(images);
    const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
    this.getValue = () => descriptor.get!.call(input) as string;
    this.setValue = value => descriptor.set!.call(input, value);
    this.setRange = input.setSelectionRange.bind(input);
    this.nativeFocus = input.focus.bind(input);
    Object.defineProperty(input, "value", { configurable: true, get: this.getValue, set: (value: string) => {
      this.setValue(value);
      if (!this.writing) this.render(value);
    } });
    input.focus = options => {
      if (!this.items.length) { this.nativeFocus(options); return; }
      editor.focus(options);
      this.place(input.selectionStart, input.selectionEnd);
    };
    input.setSelectionRange = (start, end, direction) => {
      this.setRange(start, end, direction);
      if (this.items.length) this.place(start ?? 0, end ?? 0);
    };
    createEffect(() => {
      const binding = imageView.binding;
      const items = imageView.items.map(({ id, name, url }) => {
        const old = this.itemsById.get(id);
        return { id, name, url, token: old?.name === name ? old.token : imageToken(name) };
      });
      untrack(() => this.sync(binding, items));
    });
    this.mutations.observe(editor, { subtree: true, childList: true, characterData: true,
      attributeFilter: ["data-draft-image", "data-editor-tail"] });
    onCleanup(() => this.mutations.disconnect());
    editor.addEventListener("input", event => {
      this.changed();
      if (!this.composing && input.hidden) layout.resizeAfterEdit(event);
    });
    editor.addEventListener("keydown", event => {
      if (event.isComposing || this.composing || event.keyCode === 229) return;
      if ((event.ctrlKey || event.metaKey) && ["b", "i", "u"].includes(event.key.toLowerCase())) { event.preventDefault(); return; }
      if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "Backspace" || event.key === "Delete")) {
        if (this.deleteImage(event.key === "Backspace")) { event.preventDefault(); return; }
      } else this.capture();
      const forwarded = new KeyboardEvent("keydown", { key: event.key, code: event.code, ctrlKey: event.ctrlKey,
        metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey, repeat: event.repeat,
        isComposing: event.isComposing || this.composing, bubbles: true, cancelable: true });
      input.dispatchEvent(forwarded);
      if (forwarded.defaultPrevented) event.preventDefault();
    });
    editor.addEventListener("beforeinput", event => {
      if (event.cancelable && !event.isComposing && !this.composing && ["deleteContentBackward", "deleteContentForward"].includes(event.inputType) &&
          this.deleteImage(event.inputType === "deleteContentBackward")) event.preventDefault();
    });
    editor.addEventListener("keyup", () => this.capture());
    editor.addEventListener("blur", () => this.capture());
    editor.addEventListener("compositionstart", () => {
      this.composing = true; input.dispatchEvent(new CompositionEvent("compositionstart"));
    });
    editor.addEventListener("compositionend", () => {
      this.composing = false;
      if (this.pendingRender) {
        this.pendingRender = false;
        this.render(this.getValue());
        this.place(this.input.selectionStart, this.input.selectionEnd);
        this.layout.requestComposerResize();
      } else this.changed();
      input.dispatchEvent(new CompositionEvent("compositionend"));
    });
    editor.addEventListener("paste", event => {
      if (input.readOnly) { event.preventDefault(); return; }
      const range = this.capture();
      if ([...(event.clipboardData?.files ?? [])].some(isImageFile) ||
          [...(event.clipboardData?.items ?? [])].some(item => item.kind === "file" && item.type.startsWith("image/"))) { images.paste(event); return; }
      event.preventDefault();
      const text = event.clipboardData?.getData("text/plain");
      if (text) this.insertText(text, range);
    });
    editor.addEventListener("drop", event => {
      event.preventDefault();
      if (input.readOnly) return;
      const range = this.capture();
      if (images.drop(event)) return;
      const text = event.dataTransfer?.getData("text/plain");
      if (text) this.insertText(text, range);
    });
    const selection = () => { if (document.activeElement === editor) this.capture(); };
    const focus = (event: FocusEvent) => {
      const target = event.target;
      if (target === input || target === editor || target instanceof Node && editor.contains(target)) this.editing = true;
      else if (target instanceof Element && target !== document.body && !target.closest(".image-add")) this.editing = false;
    };
    document.addEventListener("selectionchange", selection);
    document.addEventListener("focusin", focus);
    onCleanup(() => { document.removeEventListener("selectionchange", selection); document.removeEventListener("focusin", focus); });
  }
  private sync(binding: string, items: Image[]) {
    const changedBinding = binding !== this.binding;
    const sameSession = binding.slice(0, binding.lastIndexOf("\0")) === this.binding.slice(0, this.binding.lastIndexOf("\0"));
    const previous = this.items, previousById = this.itemsById;
    const byId = new Map(items.map(item => [item.id, item]));
    if (changedBinding || previous.some(old => !byId.has(old.id))) this.preview.hide();
    this.binding = binding; this.items = items; this.itemsById = byId;
    const original = this.getValue();
    // Preparing a thumbnail changes neither the chip's dimensions nor the draft.
    if (!changedBinding && !this.pendingRender && original === this.lastValue && previous.length === items.length &&
        previous.every((image, index) => image.id === items[index]?.id && image.name === items[index]?.name)) {
      this.updatePictures();
      return;
    }
    let value = original, caret = this.input.selectionStart, selectionEnd = this.input.selectionEnd;
    if (!changedBinding || sameSession) {
      for (const old of previous) if (!byId.has(old.id)) {
        const token = old.token;
        for (let at = value.indexOf(token); at >= 0; at = value.indexOf(token)) {
          value = value.slice(0, at) + value.slice(at + token.length);
          if (at < caret) caret -= Math.min(token.length, caret - at);
          if (at < selectionEnd) selectionEnd -= Math.min(token.length, selectionEnd - at);
        }
      }
      for (const image of items) if (!previousById.has(image.id) && !value.includes(image.token)) {
        const token = image.token;
        if (value.length - (selectionEnd - caret) + token.length > 65536) {
          queueMicrotask(() => { this.images.remove(image.id); });
          continue;
        }
        value = value.slice(0, caret) + token + value.slice(selectionEnd);
        caret += token.length;
        selectionEnd = caret;
      }
    }
    const focused = this.editing || document.activeElement === this.editor || document.activeElement === this.input;
    this.layout.changeViewport(() => {
      if (value !== original) {
        this.setValue(value);
        this.setRange(caret, selectionEnd);
      }
      this.render(value);
      this.layout.resizeComposer();
    });
    if (focused && !this.composing) {
      if (items.length) { this.editor.focus({ preventScroll: true }); this.place(caret, selectionEnd); }
      else this.nativeFocus({ preventScroll: true });
    }
    if ((!changedBinding || sameSession) && value !== original) this.input.dispatchEvent(new Event("input", { bubbles: true }));
    if (!this.pendingRender) this.lastValue = value;
  }
  private chip(image: Image) {
    const span = document.createElement("span");
    span.className = "rich-image";
    span.contentEditable = "false";
    span.dataset.draftImage = image.id;
    span.dataset.imageName = image.name;
    span.tabIndex = 0;
    span.setAttribute("role", "img");
    span.setAttribute("aria-label", `Image: ${image.name}`);
    const thumbnail = document.createElement("img");
    thumbnail.className = "rich-image-frame";
    thumbnail.alt = "";
    thumbnail.draggable = false;
    span.append(thumbnail);
    this.updatePicture(span, image);
    const show = () => this.preview.show(image.id, span, image.name);
    span.addEventListener("pointerenter", event => { if (event.pointerType !== "touch") show(); });
    span.addEventListener("pointerleave", () => this.preview.hide());
    span.addEventListener("focus", show);
    span.addEventListener("blur", () => this.preview.hide());
    span.addEventListener("click", show);
    return span;
  }
  private updatePicture(node: HTMLElement, image: Image) {
    node.toggleAttribute("data-preparing", !image.url);
    const thumbnail = node.querySelector("img");
    if (!thumbnail) return;
    if (!image.url) thumbnail.removeAttribute("src");
    else if (thumbnail.src !== image.url) thumbnail.src = image.url;
  }
  private updatePictures() {
    for (const node of this.editor.querySelectorAll<HTMLElement>("[data-draft-image]")) {
      const item = this.itemsById.get(node.dataset.draftImage!);
      if (!item) continue;
      this.updatePicture(node, item);
    }
  }
  private render(text: string) {
    this.lastEdit = undefined;
    if (this.composing) { this.pendingRender = true; return; }
    this.pendingRender = false;
    this.preview.hide();
    if (!this.items.length) {
      if (this.editor.firstChild) this.editor.replaceChildren();
      this.lastValue = text;
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const part of splitImageText(text, this.items.map(image => image.name))) {
      if (part.type === "text") fragment.append(document.createTextNode(part.text));
      else {
        const image = this.items.find(image => image.name === part.name);
        if (image) fragment.append(this.chip(image));
      }
    }
    fragment.append(document.createTextNode(""));
    this.editor.replaceChildren(fragment);
    this.alignFirstImage();
    this.lastValue = text;
  }
  private alignFirstImage() {
    // :first-child ignores text typed before an inline image.
    const image = this.editor.firstElementChild;
    if (!(image instanceof HTMLElement) || !image.dataset.draftImage) return;
    let first = this.editor.firstChild;
    while (first instanceof Text && !first.length) first = first.nextSibling;
    image.toggleAttribute("data-leading", first === image);
  }
  private text(node: Node, edit?: Edit, end?: { node: Node; offset: number }, base = 0): string {
    if (node instanceof Text) {
      if (edit?.caret === node) edit.caretBase = base;
      return end ? node.substringData(0, end.offset) : node.data;
    }
    if (!(node instanceof Element) && !(node instanceof DocumentFragment)) return "";
    const imageId = node instanceof HTMLElement && node.dataset.draftImage;
    if (imageId) {
      const image = this.itemsById.get(imageId);
      if (image) edit?.present.add(image.id);
      return image?.token ?? "";
    }
    if (edit && node instanceof HTMLBRElement) {
      // Native editing adds a trailing br for the caret, not another authored newline.
      const block = node.parentElement;
      let next = node.nextSibling;
      while (next instanceof Text && !next.length) next = next.nextSibling;
      node.toggleAttribute("data-editor-tail", !next && (block === this.editor || block?.tagName === "DIV" || block?.tagName === "P"));
    }
    if (node instanceof HTMLElement && node.dataset.editorTail !== undefined) return "";
    if (node.nodeName === "BR") return "\n";
    const stopBefore = end?.node === node ? node.childNodes[end.offset] : undefined;
    // A paste or native line break can leave the caret between children, not in text.
    const boundary = edit?.caret === node ? edit.boundaryOffset : undefined;
    let index = 0;
    // Checking the full prefix for each block can repeatedly flatten a growing string.
    let result = "", last = "";
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child === stopBefore) break;
      if (index++ === boundary && edit) edit.caretBase = base + result.length;
      if (child instanceof HTMLElement && ["DIV", "P"].includes(child.tagName) && last && !last.endsWith("\n")) {
        result += "\n";
        last = "\n";
      }
      if (end && child.contains(end.node)) return result + this.text(child, undefined, end);
      const part = this.text(child, edit, undefined, base + result.length);
      if (part) last = part;
      result += part;
    }
    if (index === boundary && edit) edit.caretBase = base + result.length;
    return result;
  }
  private selectionOffset(node: Node, offset: number): number {
    if (node === this.editor || node instanceof Text && node.parentNode === this.editor) {
      const stop = node === this.editor ? node.childNodes[offset] : node;
      let length = node === this.editor ? 0 : offset;
      // Count flat text without copying it. Native blocks need the serializer's newline rules.
      for (let child = this.editor.firstChild; child && child !== stop; child = child.nextSibling) {
        if (child instanceof Text) length += child.length;
        else if (child instanceof HTMLElement && (child.dataset.draftImage || child.tagName === "BR")) length += this.text(child).length;
        else return this.text(this.editor, undefined, { node, offset }).length;
      }
      return length;
    }
    return this.text(this.editor, undefined, { node, offset }).length;
  }
  private capture(selection = getSelection(), edit?: Edit) {
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const { startContainer, endContainer, startOffset } = range;
    if (!this.editor.contains(startContainer) || startContainer !== endContainer && !this.editor.contains(endContainer)) return;
    // Undo and IME may mutate the prefix before the observer callback runs.
    if (!edit && this.lastEdit && this.mutations.takeRecords().length) this.lastEdit = undefined;
    edit ??= this.lastEdit;
    const start = edit?.caretBase !== undefined && edit.caret === startContainer &&
      (edit.boundaryOffset === undefined || edit.boundaryOffset === startOffset)
      ? edit.caretBase + (edit.boundaryOffset === undefined ? startOffset : 0)
      : this.selectionOffset(startContainer, startOffset);
    let end = start;
    if (!range.collapsed) {
      end = startContainer === endContainer && startContainer instanceof Text && startContainer.parentNode === this.editor
        ? start + (range.endOffset - startOffset)
        : this.selectionOffset(endContainer, range.endOffset);
    }
    if (start !== this.input.selectionStart || end !== this.input.selectionEnd) this.setRange(start, end);
    return range;
  }
  private point(offset: number): { node: Node; offset: number } {
    let remaining = offset;
    const walk = (node: Node, index: number): { node: Node; offset: number } | undefined => {
      if (node instanceof Text) {
        const size = node.length;
        if (remaining <= size) return { node, offset: remaining };
        remaining -= size; return;
      }
      if (node instanceof HTMLElement && (node.dataset.draftImage || node.tagName === "BR")) {
        const size = this.text(node).length;
        if (remaining <= size) {
          return { node: node.parentNode!, offset: index + (remaining > 0 ? 1 : 0) };
        }
        remaining -= size; return;
      }
      let childIndex = 0;
      for (let child = node.firstChild; child; child = child.nextSibling) {
        const found = walk(child, childIndex++);
        if (found) return found;
      }
    };
    return walk(this.editor, 0) ?? { node: this.editor, offset: this.editor.childNodes.length };
  }
  private place(start: number, end: number) {
    if (!this.items.length || this.composing) return;
    const from = this.point(start), to = start === end ? from : this.point(end), range = document.createRange();
    range.setStart(from.node, from.offset); range.setEnd(to.node, to.offset);
    const selection = getSelection();
    selection?.removeAllRanges(); selection?.addRange(range);
  }
  private changed() {
    if (this.composing && this.pendingRender) return;
    this.preview.hide();
    this.alignFirstImage();
    const selection = getSelection();
    const edit: Edit = { present: new Set(), caret: selection?.isCollapsed ? selection.anchorNode : null };
    if (selection && edit.caret instanceof Element) edit.boundaryOffset = selection.anchorOffset;
    const value = this.text(this.editor, edit);
    if (value.length > 65536) { this.render(this.lastValue); return; }
    // Reuse this prefix across selectionchange and key events until the next DOM mutation.
    this.mutations.takeRecords();
    this.lastEdit = edit.caretBase === undefined ? undefined : edit;
    this.writing = true;
    try {
      if (value !== this.lastValue) { this.setValue(value); this.lastValue = value; }
      this.capture(selection, edit);
    }
    finally { this.writing = false; }
    for (const image of this.items) if (!edit.present.has(image.id)) this.images.remove(image.id);
    this.input.dispatchEvent(new Event("input", { bubbles: true }));
    // The input listener already requests a full resize while the textarea is hidden.
    if (!this.input.hidden) this.layout.requestComposerResize();
  }
  private deleteImage(backward: boolean) {
    if (this.input.readOnly || this.composing) return false;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.dataset.draftImage && this.editor.contains(focused)) {
      const range = document.createRange();
      range.selectNode(focused);
      getSelection()?.removeAllRanges(); getSelection()?.addRange(range);
    }
    const caret = this.capture();
    // A native deletion inside a text node cannot cross an image boundary.
    if (caret?.collapsed && caret.startContainer instanceof Text &&
        (backward ? caret.startOffset > 0 : caret.startOffset < caret.startContainer.length)) return false;
    let start = this.input.selectionStart, end = this.input.selectionEnd, offset = 0, matched = false;
    for (const part of splitImageText(this.getValue(), this.items.map(image => image.name))) {
      const length = part.type === "text" ? part.text.length : imageToken(part.name).length;
      if (part.type !== "text" && (start < offset + length && end > offset ||
          start === end && (backward ? start === offset + length : start === offset))) {
        start = Math.min(start, offset); end = Math.max(end, offset + length); matched = true;
      }
      offset += length;
    }
    if (!matched) return false;
    this.editor.focus({ preventScroll: true });
    this.place(start, end);
    const selection = getSelection(), range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    if (!range) return false;
    range.deleteContents(); range.collapse(true);
    selection!.removeAllRanges(); selection!.addRange(range);
    this.changed();
    return true;
  }
  private insertText(text: string, range?: Range) {
    if (this.getValue().length - (this.input.selectionEnd - this.input.selectionStart) + text.length > 65536) return;
    if (!range || document.activeElement !== this.editor) {
      this.editor.focus();
      this.place(this.input.selectionStart, this.input.selectionEnd);
      const selection = getSelection();
      range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    }
    if (!range) return;
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node); range.setStartAfter(node); range.collapse(true);
    const selection = getSelection();
    selection?.removeAllRanges(); selection?.addRange(range);
    this.changed();
  }
}
