import { createStore, reconcile } from "solid-js/store";
import { batch } from "solid-js";
import type { Session } from "../../../../src/protocol.ts";
import { binaryBytes, imageCountLimit, imageInputError, MAX_IMAGES, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, type ImageAttachment } from "../../../../extensions/copilot/image-input.mjs";
import { draftKey, type SessionTarget } from "../../app/runtime-state.ts";
import { commandId } from "../../shared/command-id.ts";
import { transferImages } from "../../shared/image-transfer.ts";
import { imageToken } from "../../../../extensions/copilot/message-images.mjs";

interface DraftImage { id: string; url: string; attachment: ImageAttachment }
interface DecodedImage { source: CanvasImageSource; width: number; height: number; close(): void }
const previews = new WeakMap<ImageAttachment, { full: Blob; thumbnail: Blob }>();
export const [imageView, setImageView] = createStore({
  items: [] as { id: string; url: string; name: string }[], supported: false, enabled: false, busy: false, binding: "",
  hint: "Reload the erga extension to enable images" as string | undefined,
});
const canvasBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Cannot encode this image.")), type, quality));

async function decodeImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
      }
      bitmap.close();
    } catch { /* Fall back to HTMLImageElement when createImageBitmap cannot decode a format. */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Unsupported image format."));
      image.src = url;
    });
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) throw new Error("Unsupported image format.");
    return { source: image, width, height, close: () => URL.revokeObjectURL(url) };
  } catch {
    URL.revokeObjectURL(url);
    throw new Error("Unsupported image format.");
  }
}

function imageAttachment(file: File, blob: Blob): Promise<ImageAttachment> {
  const stem = [...(file.name.replace(/\.[^.]*$/, "").replace(/[\u0000-\u001f\u007f/\\]/gu, "") || "image")].slice(0, 60).join("");
  const mimeType = blob.type === "image/jpeg" ? "image/jpeg" : "image/png";
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const url = String(reader.result);
      resolve({ data: url.slice(url.indexOf(",") + 1), mimeType, name: `${stem}.${mimeType === "image/png" ? "png" : "jpg"}` });
    };
    reader.readAsDataURL(blob);
  });
}

export async function prepareIssueImage(file: File) {
  const decoded = await decodeImage(file);
  try {
    if (file.type === "image/png" || file.type === "image/jpeg") return imageAttachment(file, file);
    const canvas = document.createElement("canvas");
    canvas.width = decoded.width;
    canvas.height = decoded.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image processing is unavailable.");
    context.drawImage(decoded.source, 0, 0);
    return imageAttachment(file, await canvasBlob(canvas, "image/png"));
  } finally { decoded.close(); }
}

export async function prepareImage(file: File, maxBytes = MAX_IMAGE_BYTES, maxEdge = MAX_IMAGE_EDGE): Promise<ImageAttachment> {
  if (!file.size) throw new Error("This image file is empty.");
  if (file.size > 50 * 1024 * 1024) throw new Error("Choose an image smaller than 50 MB.");
  const decoded = await decodeImage(file);
  const canvas = document.createElement("canvas");
  try {
    let result: Blob | undefined;
    for (let attempt = 0; attempt < 8 && !result; attempt++) {
      const scale = Math.min(1, maxEdge / Math.max(decoded.width, decoded.height)) * .78 ** attempt;
      canvas.width = Math.max(1, Math.round(decoded.width * scale));
      canvas.height = Math.max(1, Math.round(decoded.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Image processing is unavailable.");
      context.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
      const png = await canvasBlob(canvas, "image/png");
      if (png.size <= maxBytes) { result = png; break; }
      context.globalCompositeOperation = "destination-over";
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      for (const quality of [.84, .68, .52]) {
        const jpeg = await canvasBlob(canvas, "image/jpeg", quality);
        if (jpeg.size <= maxBytes) { result = jpeg; break; }
      }
    }
    if (!result) throw new Error("This image could not be compressed enough.");
    const attachment = await imageAttachment(file, result);
    if (Math.max(canvas.width, canvas.height) <= 128) {
      previews.set(attachment, { full: result, thumbnail: result });
      return attachment;
    }
    const thumbnail = document.createElement("canvas");
    try {
      const scale = 128 / Math.max(canvas.width, canvas.height);
      thumbnail.width = Math.max(1, Math.round(canvas.width * scale));
      thumbnail.height = Math.max(1, Math.round(canvas.height * scale));
      const context = thumbnail.getContext("2d");
      if (!context) throw new Error("Cannot preview this image.");
      context.drawImage(canvas, 0, 0, thumbnail.width, thumbnail.height);
      previews.set(attachment, { full: result, thumbnail: await canvasBlob(thumbnail, "image/png") });
    } finally { thumbnail.width = thumbnail.height = 0; }
    return attachment;
  } finally { decoded.close(); canvas.width = canvas.height = 0; }
}

function previewBlobs(attachment: ImageAttachment) {
  const cached = previews.get(attachment);
  if (cached) return cached;
  // Restored attachments may not have the original canvas output.
  const full = new Blob([binaryBytes(atob(attachment.data))], { type: attachment.mimeType });
  const blobs = { full, thumbnail: full };
  previews.set(attachment, blobs);
  return blobs;
}
let imageSequence = 0;

export function supportsImages(session: Session, modelId = session.model) {
  return Boolean(session.capabilities.input?.images && session.models?.find(model => model.id === modelId)?.supportsImages !== false);
}

export class ImageDrafts {
  private drafts = new Map<string, DraftImage[]>();
  private publishedItems: DraftImage[] | undefined;
  private key = "";
  private epoch = 0;
  private processing = false;
  private ready: boolean | undefined;
  private supported = false;
  private limit = MAX_IMAGES;
  private pickerTarget: SessionTarget | null = null;
  constructor(private changed: () => void, private refresh: () => void, private notice: (message: string) => void,
    private dropped: (key: string, names: string[]) => void = () => {}) {
    window.addEventListener("beforeunload", event => {
      if (!this.drafts.size && !this.processing) return;
      event.preventDefault(); event.returnValue = "";
    });
  }
  configure(session: Session | null, ready: boolean, local?: SessionTarget & { native?: { agent: Session["adapter"] } }, modelId = session?.model) {
    const key = session ? draftKey(session) : local ? draftKey(local) : "";
    const supported = local ? local.native?.agent !== "claude" : Boolean(session && supportsImages(session, modelId));
    const limit = imageCountLimit(session?.adapter ?? local?.native?.agent);
    if (key === this.key && ready === this.ready && supported === this.supported && limit === this.limit && this.drafts.get(key) === this.publishedItems) return;
    this.limit = limit;
    if (key !== this.key) {
      this.notice("");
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
    this.supported = supported;
    this.publish();
  }
  private publish() {
    const items = this.drafts.get(this.key);
    const full = (items?.length ?? 0) >= this.limit;
    batch(() => {
      setImageView({
        binding: this.key,
        supported: this.supported,
        enabled: Boolean(this.key && this.ready && this.supported && !this.processing && !full),
        busy: this.processing,
        hint: !this.supported ? "Image input is unavailable for this extension or model"
          : full ? `Attach up to ${this.limit} images`
          : this.processing ? "Processing image..."
          : !this.ready ? "Session is not ready for images"
          : undefined,
      });
      // Structural edits replace the array; completed previews update only their URL.
      if (items === this.publishedItems) return;
      this.publishedItems = items;
      setImageView("items", reconcile((items ?? []).map(image => ({ id: image.id, url: image.url, name: image.attachment.name ?? "image" }))));
    });
  }
  has(target: SessionTarget) { return Boolean(this.drafts.get(draftKey(target))?.length); }
  move(from: SessionTarget, to: SessionTarget) {
    const items = this.drafts.get(draftKey(from));
    if (!items) return;
    this.drafts.delete(draftKey(from));
    this.drafts.set(draftKey(to), items);
  }
  previewBlob(id: string) {
    const attachment = this.drafts.get(this.key)?.find(image => image.id === id)?.attachment;
    return attachment?.data ? previewBlobs(attachment).full : undefined;
  }
  attachments(target: SessionTarget, text = "") {
    const images = this.drafts.get(draftKey(target))?.filter(image => image.attachment.data).map(image => image.attachment);
    if (!text || !images || images.length < 2) return images;
    return images.map(image => {
      const at = text.indexOf(imageToken(image.name ?? ""));
      return { image, position: at < 0 ? Infinity : at };
    }).sort((a, b) => a.position - b.position).map(item => item.image);
  }
  async prepareIssueCopies(target: SessionTarget) {
    const key = draftKey(target), items = this.drafts.get(key);
    if (!items) throw new Error("The image draft changed.");
    const copies: ImageAttachment[] = [];
    for (const { attachment } of items) {
      if (!imageInputError([attachment])) {
        copies.push(attachment);
        continue;
      }
      const file = new File([previewBlobs(attachment).full], attachment.name ?? "image", { type: attachment.mimeType });
      const copy = await prepareImage(file).catch(() => {
        throw new Error(`Could not compress ${file.name}. Replace or remove it in the draft. Issue originals are unchanged.`);
      });
      if (this.drafts.get(key) !== items) throw new Error("The image draft changed.");
      // Inline references use the original name even when compression changes the format.
      copy.name = attachment.name;
      copies.push(copy);
    }
    const error = imageInputError(copies);
    if (error) throw new Error(error);
    return copies;
  }
  storageText(target: SessionTarget, text: string) {
    for (const image of this.drafts.get(draftKey(target)) ?? []) text = text.split(imageToken(image.attachment.name ?? "")).join("");
    return text;
  }
  get canSend() {
    const items = this.drafts.get(this.key);
    return !this.processing && (!items?.length || this.supported && items.every(image => image.attachment.data));
  }
  capturePicker() {
    const separator = this.key.lastIndexOf("\0");
    this.pickerTarget = imageView.enabled ? { id: this.key.slice(0, separator), generation: this.key.slice(separator + 1) } : null;
  }
  picked(files: FileList | null) {
    const target = this.pickerTarget;
    this.pickerTarget = null;
    if (target && files?.length) void this.add([...files], draftKey(target));
  }
  paste(event: ClipboardEvent) {
    return this.addTransfer(event, event.clipboardData);
  }
  drop(event: DragEvent) {
    return this.addTransfer(event, event.dataTransfer);
  }
  private addTransfer(event: Event, data: DataTransfer | null) {
    const files = transferImages(data);
    if (!files.length) return false;
    event.preventDefault();
    void this.add(files, this.key);
    return true;
  }
  async add(files: File[], key: string) {
    if (!files.length || !key) return;
    if (key !== this.key) { this.notice("Session changed. Reattach images before sending."); return; }
    if (!this.supported) { this.notice("Image input is unavailable for this extension or model."); return; }
    if (!this.ready) { this.notice("Session is not ready for images right now."); return; }
    if (this.processing) { this.notice("Wait for the current image to finish processing."); return; }
    if (files.length + (this.drafts.get(key)?.length ?? 0) > this.limit) { this.notice(`Attach up to ${this.limit} images.`); return; }
    if (!this.drafts.has(key) && this.drafts.size >= 100) { this.notice("Too many image drafts."); return; }
    const epoch = this.epoch;
    const pending = files.map(file => {
      const id = commandId();
      const stem = [...(file.name.replace(/\.[^.]*$/, "").replace(/[\u0000-\u001f\u007f/\\]/gu, "") || "image")].slice(0, 40).join("");
      return { file, image: { id, url: "", attachment: { name: `${stem}-${id}`, mimeType: "image/png" as const, data: "" } } };
    });
    this.drafts.set(key, [...(this.drafts.get(key) ?? []), ...pending.map(item => item.image)]);
    this.processing = true;
    this.publish();
    const input = document.getElementById("message");
    input?.focus({ preventScroll: true });
    if (document.visibilityState === "hidden") {
      // Mobile pickers can deliver files before the page regains focus.
      document.addEventListener("visibilitychange", () => {
        if (epoch === this.epoch && document.activeElement === document.body) input?.focus({ preventScroll: true });
      }, { once: true });
    }
    this.changed();
    try {
      // Paint the caret and placeholders before opening potentially large local files.
      await new Promise<void>(resolve => {
        if (document.visibilityState === "hidden") setTimeout(resolve, 0);
        else requestAnimationFrame(() => setTimeout(resolve, 0));
      });
      for (const item of pending) {
        if (!this.drafts.get(key)?.includes(item.image)) continue;
        const attachment = await prepareImage(item.file);
        if (epoch !== this.epoch || key !== this.key) return;
        const items = this.drafts.get(key);
        if (!items) continue;
        const index = items.indexOf(item.image);
        if (index < 0) continue;
        attachment.name = item.image.attachment.name;
        let bytes = attachment.data.length;
        for (const draft of this.drafts.values()) for (const image of draft) bytes += image.attachment.data.length;
        if (bytes > 16 * 1024 * 1024) throw new Error("Too many image drafts. Remove or send existing images first.");
        const url = URL.createObjectURL(previewBlobs(attachment).thumbnail);
        items[index] = { id: item.image.id, url, attachment };
        // The placeholder already changed the draft. Only refresh controls once the batch settles.
        if (items === this.publishedItems) setImageView("items", index, "url", url);
        else this.publish();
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
    const items = this.drafts.get(this.key);
    const removed = items?.find(image => image.id === id);
    if (!items || !removed) return;
    if (removed.url) URL.revokeObjectURL(removed.url);
    const next = items.filter(image => image !== removed);
    if (next.length) this.drafts.set(this.key, next); else this.drafts.delete(this.key);
    this.notice("");
    this.publish(); this.changed();
  }
  restore(target: SessionTarget, attachments: ImageAttachment[] | undefined) {
    if (!attachments?.length || this.has(target)) return;
    this.drafts.set(draftKey(target), attachments.map(attachment => ({
      id: `${Date.now()}-${++imageSequence}`, attachment, url: URL.createObjectURL(previewBlobs(attachment).thumbnail),
    })));
    this.publish();
  }
  private removeDraft(key: string) {
    for (const image of this.drafts.get(key) ?? []) if (image.url) URL.revokeObjectURL(image.url);
    this.drafts.delete(key);
  }
  take(target: SessionTarget) {
    const key = draftKey(target);
    if (key === this.key) this.notice("");
    this.removeDraft(key);
    this.publish();
  }
  clear() {
    this.epoch++; this.key = ""; this.pickerTarget = null;
    for (const key of this.drafts.keys()) this.removeDraft(key);
    this.publish();
  }
}
