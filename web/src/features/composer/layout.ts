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

  resize(maximum: number, commit: (change: () => void) => void, manualMaximum = maximum) {
    const input = this.visibleInput;
    if (!input.getClientRects().length) return false;
    const style = getComputedStyle(input);
    const width = style.width;
    if (this.measurement.style.width !== width) this.measurement.style.width = width;
    let contentHeight: number;
    if (input !== this.input) {
      this.richMeasurement.style.width = width;
      this.richMeasurement.replaceChildren(...[...input.childNodes].map(node => node.cloneNode(true)));
      contentHeight = this.richMeasurement.scrollHeight;
      this.richMeasurement.replaceChildren();
    } else {
      this.measurement.value = this.input.value;
      contentHeight = this.measurement.scrollHeight;
      this.measurement.value = "";
    }
    const natural = Math.ceil(contentHeight + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth));
    const limit = this.manualHeight === null ? input === this.input ? maximum : Math.min(manualMaximum, Math.max(maximum, 180)) : manualMaximum;
    const actualHeight = Math.min(limit, Math.max(44, this.manualHeight ?? natural));
    const height = `${actualHeight}px`;
    const overflow = natural > actualHeight ? "auto" : "hidden";
    if (input.style.height === height && input.style.overflowY === overflow && input.style.maxHeight === `${limit}px`) return false;
    commit(() => { input.style.maxHeight = `${limit}px`; input.style.height = height; input.style.overflowY = overflow; });
    return true;
  }
}
