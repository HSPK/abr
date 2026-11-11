import { onCleanup } from "solid-js";
import type { ImageDrafts } from "./images.ts";

export class ImagePreview {
  private node: HTMLElement | null = null;
  private url = "";
  private images: ImageDrafts;
  constructor(images: ImageDrafts) {
    this.images = images;
    const hide = () => this.hide();
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") this.hide(); };
    document.addEventListener("scroll", hide, true);
    document.addEventListener("visibilitychange", hide);
    document.addEventListener("pointerdown", hide);
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", hide);
    onCleanup(() => {
      this.hide();
      document.removeEventListener("scroll", hide, true);
      document.removeEventListener("visibilitychange", hide);
      document.removeEventListener("pointerdown", hide);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("resize", hide);
    });
  }
  show(id: string, anchor: HTMLElement, name: string) {
    this.hide();
    const blob = this.images.previewBlob(id);
    if (!blob) return;
    this.url = URL.createObjectURL(blob);
    const node = document.createElement("div"), picture = document.createElement("img");
    node.className = "draft-image-preview";
    node.setAttribute("role", "tooltip");
    node.setAttribute("aria-label", "Image preview");
    picture.alt = name;
    picture.onload = () => {
      if (this.node !== node || !anchor.isConnected) return;
      const rect = anchor.getBoundingClientRect(), box = node.getBoundingClientRect();
      const top = rect.top >= box.height + 16 ? rect.top - box.height - 8 : rect.bottom + 8;
      node.style.left = `${Math.max(8, Math.min(innerWidth - box.width - 8, rect.left + rect.width / 2 - box.width / 2))}px`;
      node.style.top = `${Math.max(8, Math.min(innerHeight - box.height - 8, top))}px`;
      node.style.visibility = "visible";
    };
    picture.onerror = () => { if (this.node === node) this.hide(); };
    node.style.visibility = "hidden";
    picture.src = this.url;
    node.append(picture);
    this.node = node;
    document.body.append(node);
  }
  hide() {
    this.node?.remove();
    this.node = null;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = "";
  }
}
