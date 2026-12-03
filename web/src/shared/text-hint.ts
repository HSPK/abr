/** Measure only the hovered label, not every row whenever a panel resizes. */
export function textHint(element: HTMLElement, detail?: () => string | undefined) {
  element.addEventListener("pointerenter", event => {
    if (event.pointerType === "touch") return;
    const text = element.textContent?.trim();
    const extra = detail?.();
    const hint = extra && extra !== text ? extra :
      element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight ? text : undefined;
    if (hint) element.title = hint;
  });
  element.addEventListener("pointerleave", () => element.removeAttribute("title"));
}
