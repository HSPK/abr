import { createStore, reconcile } from "solid-js/store";
import { batch } from "solid-js";
import type { Session } from "../../../../src/protocol.ts";
import { imageInfo, MAX_IMAGES, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, type ImageAttachment } from "../../../../extensions/copilot/image-input.mjs";
import { draftKey, type SessionTarget } from "../../app/runtime-state.ts";
import { commandId } from "../../shared/command-id.ts";
import { imageToken } from "../../../../extensions/copilot/message-images.mjs";

interface DraftImage { id: string; url: string; attachment: ImageAttachment }
const thumbnails = new WeakMap<ImageAttachment, Blob>();
export const [imageView, setImageView] = createStore({
  items: [] as { id: string; url: string; name: string }[], enabled: false, busy: false, binding: "",
  hint: "Reload the abr extension to enable images",
});
const canvasBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Cannot encode this image.")), type, quality));

async function prepareImage(file: File): Promise<ImageAttachment> {
  if (file.size > 20 * 1024 * 1024) throw new Error("Choose an image smaller than 20 MB.");
  const info = imageInfo(new Uint8Array(await file.arrayBuffer()));
  if (!info || !info.width || !info.height || info.width * info.height > 24_000_000 ||
      info.width > 16384 || info.height > 16384) throw new Error("Choose a PNG, JPEG or WebP image up to 24 megapixels.");
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  try {
    let result: Blob | undefined;
    for (let attempt = 0; attempt < 8 && !result; attempt++) {
      const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height)) * .78 ** attempt;
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Image processing is unavailable.");
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const png = await canvasBlob(canvas, "image/png");
      if (png.size <= MAX_IMAGE_BYTES) { result = png; break; }
      context.globalCompositeOperation = "destination-over";
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      for (const quality of [.84, .68, .52]) {
        const jpeg = await canvasBlob(canvas, "image/jpeg", quality);
        if (jpeg.size <= MAX_IMAGE_BYTES) { result = jpeg; break; }
      }
    }
    if (!result) throw new Error("This image could not be compressed enough.");
    const bytes = new Uint8Array(await result.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    const stem = [...(file.name.replace(/\.[^.]*$/, "").replace(/[\u0000-\u001f\u007f/\\]/gu, "") || "image")].slice(0, 60).join("");
    const mimeType = result.type === "image/png" ? "image/png" : "image/jpeg";
    const attachment: ImageAttachment = { data: btoa(binary), mimeType, name: `${stem}.${mimeType === "image/png" ? "png" : "jpg"}` };
    const thumbnail = document.createElement("canvas");
    try {
      const scale = Math.min(1, 128 / Math.max(canvas.width, canvas.height));
      thumbnail.width = Math.max(1, Math.round(canvas.width * scale));
      thumbnail.height = Math.max(1, Math.round(canvas.height * scale));
      const context = thumbnail.getContext("2d");
      if (!context) throw new Error("Cannot preview this image.");
      context.drawImage(canvas, 0, 0, thumbnail.width, thumbnail.height);
      thumbnails.set(attachment, await canvasBlob(thumbnail, "image/png"));
    } finally { thumbnail.width = thumbnail.height = 0; }
    return attachment;
  } finally { bitmap.close(); canvas.width = canvas.height = 0; }
}

function preview(attachment: ImageAttachment): DraftImage {
  const blob = thumbnails.get(attachment) ?? new Blob([Uint8Array.from(atob(attachment.data), character => character.charCodeAt(0))], { type: attachment.mimeType });
  return { id: `${Date.now()}-${++imageSequence}`, attachment, url: URL.createObjectURL(blob) };
}
let imageSequence = 0;

export class ImageDrafts {
  private drafts = new Map<string, DraftImage[]>();
  private key = "";
  private epoch = 0;
  private processing = false;
  private ready = false;
  private supported = false;
  private pickerTarget: SessionTarget | null = null;
  constructor(private changed: () => void, private refresh: () => void, private notice: (message: string) => void,
    private dropped: (key: string, names: string[]) => void = () => {}) {
    window.addEventListener("beforeunload", event => {
      if (!this.drafts.size && !this.processing) return;
      event.preventDefault(); event.returnValue = "";
    });
  }
  configure(session: Session | null, ready: boolean) {
    const key = session ? draftKey(session) : "";
    if (key !== this.key) {
      this.epoch++;
      this.discardPending(this.key);
      this.key = key;
      if (session) for (const old of this.drafts.keys()) {
        if (old !== key && old.slice(0, old.lastIndexOf("\0")) === session.id) {
          this.dropped(old, (this.drafts.get(old) ?? []).map(image => image.attachment.name ?? ""));
          this.removeDraft(old);
          this.notice("Session changed. Reattach images before sending.");
        }
      }
    }
    this.ready = ready;
    this.supported = Boolean(session?.capabilities.input?.images &&
      session.models?.find(model => model.id === session.model)?.supportsImages !== false);
    this.publish();
  }
  private publish() {
    batch(() => { setImageView({
      binding: this.key,
      enabled: Boolean(this.key && this.ready && this.supported && !this.processing && (this.drafts.get(this.key)?.length ?? 0) < MAX_IMAGES),
      busy: this.processing,
      hint: this.supported ? "Add images" : "Image input is unavailable for this extension or model",
    });
    setImageView("items", reconcile((this.drafts.get(this.key) ?? []).map(image => ({ id: image.id, url: image.url, name: image.attachment.name ?? "image" }))));
    });
  }
  has(target: SessionTarget) { return Boolean(this.drafts.get(draftKey(target))?.length); }
  previewBlob(id: string) {
    const attachment = this.drafts.get(this.key)?.find(image => image.id === id)?.attachment;
    return attachment?.data ? new Blob([Uint8Array.from(atob(attachment.data), character => character.charCodeAt(0))],
      { type: attachment.mimeType }) : undefined;
  }
  attachments(target: SessionTarget, text = "") {
    const images = this.drafts.get(draftKey(target))?.filter(image => image.attachment.data).map(image => image.attachment);
    const position = (image: ImageAttachment) => { const at = text.indexOf(imageToken(image.name ?? "")); return at < 0 ? Infinity : at; };
    return images?.sort((a, b) => position(a) - position(b));
  }
  storageText(target: SessionTarget, text: string) {
    for (const image of this.drafts.get(draftKey(target)) ?? []) text = text.split(imageToken(image.attachment.name ?? "")).join("");
    return text;
  }
  get canSend() { return !this.processing && !(this.drafts.get(this.key) ?? []).some(image => !image.attachment.data) && (!this.drafts.get(this.key)?.length || this.supported); }
  capturePicker() {
    const separator = this.key.lastIndexOf("\0");
    this.pickerTarget = imageView.enabled ? { id: this.key.slice(0, separator), generation: this.key.slice(separator + 1) } : null;
  }
  picked(files: FileList | null) {
    const target = this.pickerTarget;
    this.pickerTarget = null;
    if (target && files) { void this.add([...files], draftKey(target)); this.focus(draftKey(target)); }
  }
  paste(event: ClipboardEvent) {
    const files = [...(event.clipboardData?.files ?? [])].filter(file => file.type.startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    void this.add(files, this.key);
    this.focus(this.key);
  }
  private focus(key: string) {
    queueMicrotask(() => { if (key === this.key) document.getElementById("message")?.focus({ preventScroll: true }); });
  }
  async add(files: File[], key: string) {
    if (!key || key !== this.key) return;
    if (!imageView.enabled) { this.notice(imageView.hint); return; }
    if (files.length + (this.drafts.get(key)?.length ?? 0) > MAX_IMAGES) { this.notice("Attach up to four images."); return; }
    if (!this.drafts.has(key) && this.drafts.size >= 100) { this.notice("Too many image drafts."); return; }
    const epoch = this.epoch;
    const pending = files.map(file => {
      const id = commandId();
      const stem = [...(file.name.replace(/\.[^.]*$/, "").replace(/[\u0000-\u001f\u007f/\\]/gu, "") || "image")].slice(0, 40).join("");
      return { file, image: { id, url: "", attachment: { name: `${stem}-${id}`, mimeType: "image/png" as const, data: "" } } };
    });
    this.drafts.set(key, [...(this.drafts.get(key) ?? []), ...pending.map(item => item.image)]);
    this.processing = true; this.publish(); this.changed(); this.refresh();
    try {
      for (const item of pending) {
        if (!(this.drafts.get(key) ?? []).some(image => image.id === item.image.id)) continue;
        const attachment = await prepareImage(item.file);
        if (epoch !== this.epoch || key !== this.key) return;
        if (!(this.drafts.get(key) ?? []).some(image => image.id === item.image.id)) continue;
        attachment.name = item.image.attachment.name;
        const bytes = [...this.drafts.values()].flat().reduce((total, image) => total + image.attachment.data.length, attachment.data.length);
        if (bytes > 16 * 1024 * 1024 || !this.drafts.has(key) && this.drafts.size >= 100) throw new Error("Too many image drafts. Remove or send existing images first.");
        this.drafts.set(key, (this.drafts.get(key) ?? []).map(image => image.id === item.image.id ? { ...preview(attachment), id: image.id } : image));
        this.publish(); this.changed();
      }
      this.notice("");
    } catch (error) {
      if (epoch === this.epoch) this.notice(error instanceof Error ? error.message : "Cannot read this image.");
    } finally { this.discardPending(key); this.processing = false; this.publish(); this.refresh(); }
  }
  private discardPending(key: string) {
    const items = this.drafts.get(key) ?? [];
    const removed = items.filter(image => !image.attachment.data);
    if (!removed.length) return;
    const remaining = items.filter(image => image.attachment.data);
    if (remaining.length) this.drafts.set(key, remaining); else this.drafts.delete(key);
    this.dropped(key, removed.map(image => image.attachment.name ?? ""));
  }
  remove(id: string) {
    const items = this.drafts.get(this.key) ?? [];
    for (const image of items) if (image.id === id) URL.revokeObjectURL(image.url);
    const next = items.filter(image => image.id !== id);
    if (next.length) this.drafts.set(this.key, next); else this.drafts.delete(this.key);
    this.publish(); this.changed();
  }
  restore(target: SessionTarget, attachments: ImageAttachment[] | undefined) {
    if (!attachments?.length || this.has(target)) return;
    this.drafts.set(draftKey(target), attachments.map(preview));
    this.publish();
  }
  private removeDraft(key: string) {
    for (const image of this.drafts.get(key) ?? []) URL.revokeObjectURL(image.url);
    this.drafts.delete(key);
  }
  take(target: SessionTarget) { this.removeDraft(draftKey(target)); this.publish(); }
  clear() {
    this.epoch++; this.key = ""; this.pickerTarget = null;
    for (const key of this.drafts.keys()) this.removeDraft(key);
    this.publish();
  }
}
