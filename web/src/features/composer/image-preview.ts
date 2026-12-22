import { onCleanup } from "solid-js";
import type { ImageDrafts } from "./images.ts";

export class ImagePreview {
  private active: { id: string; anchor: HTMLElement; node: HTMLElement; url: string } | undefined;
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
    if (this.active?.anchor === anchor && this.active.id === id) return;
    this.hide();
    const blob = this.images.previewBlob(id);
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const node = document.createElement("div"), picture = document.createElement("img");
    node.className = "draft-image-preview";
    node.setAttribute("role", "tooltip");
    node.setAttribute("aria-label", "Image preview");
    picture.alt = name;
    picture.onload = () => {
      if (this.active?.node !== node) return;
      if (!anchor.isConnected) { this.hide(); return; }
      const rect = anchor.getBoundingClientRect(), box = node.getBoundingClientRect();
      const top = rect.top >= box.height + 16 ? rect.top - box.height - 8 : rect.bottom + 8;
      node.style.left = `${Math.max(8, Math.min(innerWidth - box.width - 8, rect.left + rect.width / 2 - box.width / 2))}px`;
      node.style.top = `${Math.max(8, Math.min(innerHeight - box.height - 8, top))}px`;
      node.style.visibility = "visible";
    };
    picture.onerror = () => { if (this.active?.node === node) this.hide(); };
    node.style.visibility = "hidden";
    node.append(picture);
    this.active = { id, anchor, node, url };
    document.body.append(node);
    picture.src = url;
  }
  hide() {
    if (!this.active) return;
    this.active.node.remove();
    URL.revokeObjectURL(this.active.url);
    this.active = undefined;
  }
}
