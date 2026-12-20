import { createEffect, onCleanup, untrack } from "solid-js";
import { imageToken, splitImageText } from "../../../../extensions/copilot/message-images.mjs";
import { imageView, isImageFile, type ImageDrafts } from "./images.ts";
import { ImagePreview } from "./image-preview.ts";
import type { WorkspaceLayout } from "../../app/workspace.ts";
import type { Draft } from "../../app/runtime-state.ts";
import "./rich-input.css";

type Image = typeof imageView.items[number];
export function dropImageDraftMarkers(drafts: Map<string, Draft>, key: string, names: string[],
  selectedId?: string, input?: HTMLTextAreaElement) {
  const sessionId = key.slice(0, key.lastIndexOf("\0"));
  for (const [candidate, draft] of drafts) if (candidate.slice(0, candidate.lastIndexOf("\0")) === sessionId) {
    for (const name of names) draft.text = draft.text.split(imageToken(name)).join("");
  }
  if (input && selectedId === sessionId) {
    let text = input.value;
    for (const name of names) text = text.split(imageToken(name)).join("");
    if (text !== input.value) input.value = text;
  }
}
export class RichInput {
  private items: Image[] = [];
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
      const binding = imageView.binding, items = imageView.items.map(item => ({ ...item }));
      untrack(() => this.sync(binding, items));
    });
    editor.addEventListener("input", () => this.changed());
    editor.addEventListener("keydown", event => {
      if (event.isComposing || this.composing || event.keyCode === 229) return;
      if ((event.ctrlKey || event.metaKey) && ["b", "i", "u"].includes(event.key.toLowerCase())) { event.preventDefault(); return; }
      this.capture();
      if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "Backspace" || event.key === "Delete") &&
          this.deleteImage(event.key === "Backspace")) { event.preventDefault(); return; }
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
      this.capture();
      if ([...(event.clipboardData?.files ?? [])].some(isImageFile) ||
          [...(event.clipboardData?.items ?? [])].some(item => item.kind === "file" && item.type.startsWith("image/"))) { images.paste(event); return; }
      event.preventDefault();
      const text = event.clipboardData?.getData("text/plain");
      if (text) this.insertText(text);
    });
    editor.addEventListener("drop", event => {
      event.preventDefault();
      if (input.readOnly) return;
      this.capture();
      if (images.drop(event)) return;
      const text = event.dataTransfer?.getData("text/plain");
      if (text) this.insertText(text);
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
    const previous = this.items;
    if (changedBinding || previous.some(old => !items.some(item => item.id === old.id))) this.preview.hide();
    this.binding = binding; this.items = items;
    const original = this.getValue();
    let value = original, caret = this.input.selectionStart, selectionEnd = this.input.selectionEnd;
    if (!changedBinding || sameSession) {
      for (const old of previous) if (!items.some(item => item.id === old.id)) {
        const token = imageToken(old.name);
        for (let at = value.indexOf(token); at >= 0; at = value.indexOf(token)) {
          value = value.slice(0, at) + value.slice(at + token.length);
          if (at < caret) caret -= Math.min(token.length, caret - at);
          if (at < selectionEnd) selectionEnd -= Math.min(token.length, selectionEnd - at);
        }
      }
      for (const image of items) if (!previous.some(old => old.id === image.id) && !value.includes(imageToken(image.name))) {
        const token = imageToken(image.name);
        if (value.length - (selectionEnd - caret) + token.length > 65536) {
          queueMicrotask(() => { this.images.remove(image.id); });
          continue;
        }
        value = value.slice(0, caret) + token + value.slice(selectionEnd);
        caret += token.length;
        selectionEnd = caret;
      }
    }
    const sameMarkup = !this.pendingRender && value === this.lastValue && !changedBinding && previous.length === items.length &&
      previous.every((image, index) => image.id === items[index]?.id);
    const focused = this.editing || document.activeElement === this.editor || document.activeElement === this.input;
    this.layout.changeViewport(() => {
      this.setValue(value);
      this.setRange(caret, selectionEnd);
      if (sameMarkup) this.updatePictures();
      else this.render(value);
      this.layout.resizeComposer();
    });
    if (focused && !this.composing && !sameMarkup) {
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
      const item = this.items.find(image => image.id === node.dataset.draftImage);
      if (!item) continue;
      this.updatePicture(node, item);
    }
  }
  private render(text: string) {
    if (this.composing) { this.pendingRender = true; return; }
    this.pendingRender = false;
    this.preview.hide();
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
  private text(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
    if (!(node instanceof Element) && !(node instanceof DocumentFragment)) return "";
    if (node instanceof HTMLElement && node.dataset.draftImage) {
      const image = this.items.find(item => item.id === node.dataset.draftImage);
      return image ? imageToken(image.name) : "";
    }
    if (node instanceof HTMLElement && node.dataset.editorTail !== undefined) return "";
    if (node.nodeName === "BR") return "\n";
    let result = "";
    for (const child of node.childNodes) {
      if (child instanceof HTMLElement && ["DIV", "P"].includes(child.tagName) && result && !result.endsWith("\n")) result += "\n";
      result += this.text(child);
    }
    return result;
  }
  private capture() {
    const selection = getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!this.editor.contains(range.startContainer) || !this.editor.contains(range.endContainer)) return;
    const prefix = range.cloneRange(); prefix.selectNodeContents(this.editor); prefix.setEnd(range.startContainer, range.startOffset);
    const through = range.cloneRange(); through.selectNodeContents(this.editor); through.setEnd(range.endContainer, range.endOffset);
    this.setRange(this.text(prefix.cloneContents()).length, this.text(through.cloneContents()).length);
  }
  private point(offset: number): { node: Node; offset: number } {
    let remaining = offset;
    const walk = (node: Node): { node: Node; offset: number } | undefined => {
      if (node.nodeType === Node.TEXT_NODE) {
        const size = node.nodeValue?.length ?? 0;
        if (remaining <= size) return { node, offset: remaining };
        remaining -= size; return;
      }
      if (node instanceof HTMLElement && (node.dataset.draftImage || node.tagName === "BR")) {
        const size = this.text(node).length;
        const parent = node.parentNode!;
        const index = [...parent.childNodes].indexOf(node);
        if (remaining <= size) return { node: parent, offset: index + (remaining > 0 ? 1 : 0) };
        remaining -= size; return;
      }
      for (const child of node.childNodes) {
        const found = walk(child);
        if (found) return found;
      }
    };
    return walk(this.editor) ?? { node: this.editor, offset: this.editor.childNodes.length };
  }
  private place(start: number, end: number) {
    if (!this.items.length || this.composing) return;
    const from = this.point(start), to = this.point(end), range = document.createRange();
    range.setStart(from.node, from.offset); range.setEnd(to.node, to.offset);
    const selection = getSelection();
    selection?.removeAllRanges(); selection?.addRange(range);
  }
  private normalizeBreaks() {
    for (const tail of this.editor.querySelectorAll("br[data-editor-tail]")) tail.removeAttribute("data-editor-tail");
    // Native editing adds a trailing br for the caret, not another authored newline.
    for (const block of [this.editor, ...this.editor.querySelectorAll("div, p")]) {
      let tail = block.lastChild;
      while (tail instanceof Text && !tail.length) tail = tail.previousSibling;
      if (tail instanceof HTMLBRElement) tail.dataset.editorTail = "";
    }
  }
  private changed() {
    if (this.composing && this.pendingRender) return;
    this.preview.hide();
    this.normalizeBreaks();
    this.alignFirstImage();
    const value = this.text(this.editor);
    if (value.length > 65536) { this.render(this.lastValue); return; }
    this.writing = true;
    try { this.setValue(value); this.lastValue = value; this.capture(); }
    finally { this.writing = false; }
    const present = new Set([...this.editor.querySelectorAll<HTMLElement>("[data-draft-image]")].map(node => node.dataset.draftImage));
    for (const image of this.items) if (!present.has(image.id)) this.images.remove(image.id);
    this.input.dispatchEvent(new Event("input", { bubbles: true }));
    this.layout.requestComposerResize();
  }
  private deleteImage(backward: boolean) {
    if (this.input.readOnly || this.composing) return false;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.dataset.draftImage && this.editor.contains(focused)) {
      const range = document.createRange();
      range.selectNode(focused);
      getSelection()?.removeAllRanges(); getSelection()?.addRange(range);
    }
    this.capture();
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
  private insertText(text: string) {
    if (this.getValue().length - (this.input.selectionEnd - this.input.selectionStart) + text.length > 65536) return;
    this.editor.focus();
    this.place(this.input.selectionStart, this.input.selectionEnd);
    const selection = getSelection(), range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    if (!range) return;
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node); range.setStartAfter(node); range.collapse(true);
    selection!.removeAllRanges(); selection!.addRange(range);
    this.changed();
  }
}
