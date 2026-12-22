import { onCleanup } from "solid-js";

export function createScrollIndicator() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  return (element: HTMLElement) => {
    if (!element.dataset.scrolling) element.dataset.scrolling = "true";
    clearTimeout(timer);
    timer = setTimeout(() => delete element.dataset.scrolling, 700);
  };
}
