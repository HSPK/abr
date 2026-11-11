export function openContextMenu(anchor: HTMLElement, point?: { x: number; y: number }) {
  if (anchor.matches("button")) {
    anchor.dataset.contextTrigger = "true";
    if (anchor.getAttribute("aria-expanded") === "true") {
      anchor.dispatchEvent(new Event("abr:close-context-menu", { bubbles: true }));
      return;
    }
  }
  const bounds = anchor.getBoundingClientRect();
  anchor.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, clientX: point?.x ?? bounds.left, clientY: point?.y ?? bounds.bottom,
  }));
}
