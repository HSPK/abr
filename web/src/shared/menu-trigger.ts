export function openContextMenu(anchor: HTMLElement, point?: { x: number; y: number }) {
  if (anchor.matches("button")) {
    anchor.dataset.contextTrigger = "true";
    if (anchor.getAttribute("aria-expanded") === "true") {
      anchor.dispatchEvent(new Event("abr:close-context-menu", { bubbles: true }));
      return;
    }
  }
  if (!point) {
    const bounds = anchor.getBoundingClientRect();
    point = { x: bounds.left, y: bounds.bottom };
  }
  anchor.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, clientX: point.x, clientY: point.y,
  }));
}
