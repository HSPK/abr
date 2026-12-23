export function inlineEditKey(event: KeyboardEvent & { currentTarget: HTMLInputElement }, cancel: () => void): void {
  if (event.isComposing || event.keyCode === 229 || (event.key !== "Enter" && event.key !== "Escape")) return;
  event.preventDefault();
  event.stopPropagation();
  const input = event.currentTarget;
  if (event.key === "Escape") cancel();
  input.blur();
}
