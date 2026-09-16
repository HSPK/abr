export class ComposerLayout {
  constructor(input) {
    this.input = input;
    this.measurement = document.createElement("textarea");
    this.measurement.className = "composer-measure";
    this.measurement.setAttribute("aria-hidden", "true");
    this.measurement.tabIndex = -1;
    this.measurement.inert = true;
    this.measurement.rows = 1;
    this.measurement.wrap = input.wrap;
    input.parentElement.append(this.measurement);
  }

  resize(maximum, commit) {
    const input = this.input;
    if (!input.getClientRects().length) return false;
    const width = `${input.getBoundingClientRect().width}px`;
    if (this.measurement.style.width !== width) this.measurement.style.width = width;
    this.measurement.value = input.value;
    const contentHeight = this.measurement.scrollHeight;
    this.measurement.value = "";
    const style = getComputedStyle(input);
    const natural = Math.ceil(contentHeight + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth));
    const height = `${Math.min(maximum, Math.max(44, natural))}px`;
    const overflow = natural > maximum ? "auto" : "hidden";
    if (input.style.height === height && input.style.overflowY === overflow) return false;
    commit(() => { input.style.height = height; input.style.overflowY = overflow; });
    return true;
  }
}
