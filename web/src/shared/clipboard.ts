export async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {}

  const active = document.activeElement;
  const selection = document.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : [];
  const input = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ? active : undefined;
  const start = input?.selectionStart, end = input?.selectionEnd, direction = input?.selectionDirection;
  const buffer = document.createElement("textarea");
  buffer.className = "clipboard-copy-buffer";
  buffer.value = text;
  buffer.readOnly = true;
  buffer.tabIndex = -1;
  buffer.setAttribute("aria-label", "Copy buffer");
  const container = active?.closest('[role="dialog"],[role="alertdialog"],[role="menu"],dialog') ?? document.body;
  let copied = false;
  try {
    container.append(buffer);
    buffer.focus({ preventScroll: true });
    buffer.select();
    buffer.setSelectionRange(0, text.length);
    copied = document.execCommand("copy");
  } finally {
    buffer.remove();
    if (active instanceof HTMLElement && active.isConnected) active.focus({ preventScroll: true });
    if (selection) {
      selection.removeAllRanges();
      for (const range of ranges) if (range.startContainer.isConnected && range.endContainer.isConnected) selection.addRange(range);
    }
    if (input?.isConnected && start != null && end != null) input.setSelectionRange(start, end, direction ?? undefined);
  }
  if (!copied) throw new Error("Clipboard copy is unavailable");
}
