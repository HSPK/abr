function overflowsByLineBreaks(text: string, height: number, lineHeight: number) {
  if (!(lineHeight > 0)) return false;
  let start = 0;
  for (let lines = 1; lines * lineHeight <= height; lines++) {
    const end = text.indexOf("\n", start);
    if (end < 0) return false;
    start = end + 1;
  }
  return true;
}

export class ComposerLayout {
  declare input: HTMLTextAreaElement;
  declare measurement: HTMLTextAreaElement;
  private richMeasurement: HTMLDivElement;
  manualHeight: number | null = null;
  constructor(input: HTMLTextAreaElement) {
    this.input = input;
    this.measurement = document.createElement("textarea");
    this.measurement.className = "composer-measure";
    this.measurement.setAttribute("aria-hidden", "true");
    this.measurement.tabIndex = -1;
    this.measurement.inert = true;
    this.measurement.rows = 1;
    this.measurement.wrap = input.wrap;
    if (!input.parentElement) throw new Error("Composer must be mounted before measuring");
    input.parentElement.append(this.measurement);
    this.richMeasurement = document.createElement("div");
    this.richMeasurement.className = "rich-message rich-message-measure";
    this.richMeasurement.inert = true;
    this.richMeasurement.setAttribute("aria-hidden", "true");
    input.parentElement.append(this.richMeasurement);
  }
  get visibleInput(): HTMLElement {
    const rich = document.getElementById("message-rich");
    return rich && !rich.hidden ? rich : this.input;
  }
  get zoom() {
    return parseFloat(getComputedStyle(this.visibleInput).zoom) || 1;
  }

  hasStableHeight(input: HTMLElement, nextLimit?: number) {
    const limit = nextLimit ?? parseFloat(input.style.maxHeight);
    const minimum = Math.min(limit, Math.max(44, this.manualHeight ?? 0));
    if (input.style.height === `${minimum}px` && input.style.overflowY === "hidden") {
      return input.scrollHeight <= input.clientHeight;
    }
    const cap = Math.min(this.manualHeight ?? limit, limit);
    if (input.style.height !== `${cap}px` || input.style.overflowY !== "auto") return false;
    if (input.clientWidth === input.offsetWidth) return input.scrollHeight > input.clientHeight;
    // On text-only edits, explicit lines can prove overflow even with a classic
    // scrollbar. A full resize checks them below using the new layout metrics.
    return nextLimit === undefined && input === this.input &&
      overflowsByLineBreaks(this.input.value, cap, parseFloat(getComputedStyle(input).lineHeight));
  }

  private measureText(width: string) {
    if (this.measurement.style.width !== width) this.measurement.style.width = width;
    this.measurement.value = this.input.value;
    const height = this.measurement.scrollHeight;
    this.measurement.value = "";
    return height;
  }

  wrappedTextHeight(style: CSSStyleDeclaration) {
    const input = this.input;
    if (this.manualHeight !== null || input.style.overflowY !== "hidden" || parseFloat(input.style.height) <= 44) return;
    const borders = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    const scrollHeight = input.scrollHeight;
    // Explicit lines can rule out shrinking even when scrollHeight is pinned
    // to the current box. scrollHeight rounds to whole CSS pixels.
    const text = input.value;
    if (text.includes("\n") && (parseFloat(style.zoom) || 1) === 1) {
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      if (overflowsByLineBreaks(text, scrollHeight - padding - 0.5, parseFloat(style.lineHeight))) {
        return Math.ceil(scrollHeight + borders);
      }
    }
    const content = scrollHeight > input.clientHeight ? scrollHeight : this.measureText(style.width);
    return Math.ceil(content + borders);
  }

  resize(input: HTMLElement, style: CSSStyleDeclaration, manualMaximum: number, commit: (change: () => void) => void,
    wrappedHeight?: number) {
    const fiveLines = Math.ceil(parseFloat(style.lineHeight) * 5 + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom));
    const maximum = Math.max(input === this.input ? 44 : 180, fiveLines);
    const limit = this.manualHeight === null ? Math.min(manualMaximum, maximum) : manualMaximum;
    const maxHeight = `${limit}px`;
    if (this.hasStableHeight(input, limit)) {
      if (input.style.maxHeight === maxHeight) return false;
      input.style.maxHeight = maxHeight;
      return true;
    }
    const cap = Math.min(this.manualHeight ?? limit, limit);
    const borders = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    const richHeight = input !== this.input && input.style.overflowY === "hidden" ? input.scrollHeight : 0;
    let natural: number;
    if (richHeight && richHeight > input.clientHeight) {
      // Growing at full width exposes the natural height without cloning the rich draft.
      natural = Math.ceil(richHeight + borders);
    } else if (input !== this.input) {
      const width = style.width;
      if (this.richMeasurement.style.width !== width) this.richMeasurement.style.width = width;
      this.richMeasurement.replaceChildren(...[...input.childNodes].map(node => node.cloneNode(true)));
      natural = Math.ceil(this.richMeasurement.scrollHeight + borders);
      this.richMeasurement.replaceChildren();
    } else if (wrappedHeight !== undefined) {
      natural = wrappedHeight;
    } else if (input.style.overflowY === "hidden" && input.scrollHeight > Math.max(cap, input.clientHeight)) {
      // A large paste already overflows at full width; don't lay it out twice.
      natural = cap + 1;
    } else if (overflowsByLineBreaks(this.input.value, cap, parseFloat(style.lineHeight))) {
      // A classic scrollbar can force extra wraps, but cannot change the number of explicit lines.
      natural = cap + 1;
    } else {
      natural = Math.ceil(this.measureText(style.width) + borders);
    }
    const actualHeight = Math.min(limit, Math.max(44, this.manualHeight ?? natural));
    const height = `${actualHeight}px`;
    const overflow = natural > actualHeight ? "auto" : "hidden";
    if (input.style.height === height && input.style.overflowY === overflow && input.style.maxHeight === maxHeight) return false;
    const apply = () => { input.style.maxHeight = maxHeight; input.style.height = height; input.style.overflowY = overflow; };
    // Only an outer height change moves the transcript's reading anchor.
    if (input.style.height === height) apply();
    else commit(apply);
    return true;
  }
}
