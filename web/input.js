import { promptSyntaxError } from "../extensions/copilot/input.mjs";

export function slashName(text) {
  const match = /^\s*\/([^\s]*)/.exec(text);
  return match ? match[1].toLowerCase() : null;
}

export const inputModes = {
  auto: { value: "auto", label: "Auto", description: "Use the extension's compatibility mode. Update older extensions for CLI-style sending." },
  enqueue: { value: "enqueue", label: "Queue", description: "Explicitly queue this input in Copilot." },
  immediate: { value: "immediate", label: "Immediate", description: "Start an idle session or steer active work, without cancelling it." },
};

export function validInputCapabilities(input) {
  return input === undefined || (input !== null && typeof input === "object" &&
    Array.isArray(input.modes) && input.modes.length > 0 && input.modes.every((mode) => Object.hasOwn(inputModes, mode)) &&
    input.modes.includes(input.defaultMode) && Array.isArray(input.slashCommands) &&
    input.slashCommands.every((command) => command && typeof command.name === "string" &&
      typeof command.description === "string" && (command.usage === undefined || typeof command.usage === "string")));
}

export function inputOptions(session) {
  const input = session?.capabilities.input;
  const legacy = session?.adapter === "extension" && !input;
  const modes = input?.modes ?? ["auto"];
  const nativeSending = modes.includes("immediate");
  const presentedModes = nativeSending ? ["immediate", "enqueue"].filter((mode) => modes.includes(mode)) : modes;
  return {
    modes: presentedModes.map((mode) => legacy ? { ...inputModes[mode], label: "Legacy send" } : inputModes[mode]),
    defaultMode: nativeSending ? "immediate" : input?.defaultMode ?? "auto",
    commands: (input?.slashCommands ?? []).map((command) => ({ ...command, arguments: Boolean(command.usage?.includes(" ")) })),
    hint: legacy ? "Reload abr extension to enable all input modes." : "",
  };
}

export class InputComposer {
  constructor({ ui, render, onChange, onResize }) {
    this.ui = ui;
    this.render = render;
    this.onChange = onChange;
    this.onResize = onResize;
    this.key = null;
    this.modes = [];
    this.commands = [];
    this.items = [];
    this.active = 0;
    this.enabled = false;
    this.composing = false;
    this.navigated = false;
    ui["input-mode"].addEventListener("change", () => { this.update(); onChange(); });
    ui.message.addEventListener("compositionstart", () => { this.composing = true; this.close(); });
    ui.message.addEventListener("compositionend", () => { this.composing = false; this.update(); });
    ui.message.addEventListener("input", () => { this.update(); this.complete(); });
    ui.message.addEventListener("keydown", (event) => {
      if (this.composing || event.isComposing || event.keyCode === 229 || ui["slash-suggestions"].hidden) return;
      if (event.key === "Escape") { event.preventDefault(); this.close(); return; }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        this.navigated = true;
        this.active = Math.max(0, Math.min(this.items.length - 1, this.active + (event.key === "ArrowDown" ? 1 : -1)));
        this.highlight();
      } else if ((event.key === "Tab" || (event.key === "Enter" && (this.incomplete || this.navigated))) &&
          !event.shiftKey && !event.ctrlKey && !event.metaKey && this.items[this.active]) {
        event.preventDefault();
        this.choose(this.items[this.active]);
      }
    });
    document.addEventListener("pointerdown", (event) => {
      if (!ui["slash-suggestions"].contains(event.target) && event.target !== ui.message) this.close();
    });
    window.addEventListener("resize", () => this.position());
    window.visualViewport?.addEventListener("resize", () => this.position());
    document.addEventListener("abr:layout", () => this.position());
  }

  configure(key, { modes, commands, defaultMode = "auto", hint = "" }, preferredMode) {
    const previous = key === this.key ? this.mode : preferredMode ?? defaultMode;
    const signature = JSON.stringify([key, modes, commands, previous, hint]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.key = key;
    this.modes = modes;
    this.defaultMode = defaultMode;
    this.commands = commands;
    this.hint = hint;
    const options = modes.map((mode) => {
      const option = this.render.node("option", "", mode.label);
      option.value = mode.value;
      return option;
    });
    if (!modes.some((mode) => mode.value === previous)) {
      const unavailable = this.render.node("option", "", "Unavailable mode");
      unavailable.value = previous;
      unavailable.disabled = true;
      options.push(unavailable);
    }
    this.ui["input-mode"].replaceChildren(...options);
    this.ui["input-mode"].value = previous;
    this.close();
    this.update();
  }

  get mode() { return this.ui["input-mode"].value || this.defaultMode || "auto"; }

  get incomplete() {
    const text = this.ui.message.value.trimStart();
    const name = slashName(text);
    return name !== null && (!name || (!/\s/.test(text) &&
      !this.commands.some((command) => command.name === name) &&
      this.commands.some((command) => command.name.startsWith(name))));
  }

  get valid() { return !this.incomplete && !this.error; }

  get error() {
    const name = slashName(this.ui.message.value);
    if (name === null) return promptSyntaxError(this.ui.message.value) ||
      (this.modes.some((mode) => mode.value === this.mode) ? "" : "This mode is unavailable. Choose another input mode.");
    if (this.ui.message.value.length > 4096) return "Slash commands must be at most 4,096 characters.";
    if (this.incomplete) return "";
    if (!this.commands.some((command) => command.name === name)) return `/${name.slice(0, 64)} is not available remotely. Use the local Copilot terminal.`;
    return "";
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    this.ui["input-mode"].disabled = !enabled ||
      (this.modes.length < 2 && this.modes.some((mode) => mode.value === this.mode)) ||
      slashName(this.ui.message.value) !== null;
    if (!enabled) this.close();
  }

  update() {
    const error = this.error;
    this.ui["input-help"].textContent = error || this.hint;
    this.ui["input-help"].hidden = !error && !this.hint;
    this.ui.message.setAttribute("aria-invalid", String(Boolean(error)));
    this.ui["input-mode"].title = this.modes.find((mode) => mode.value === this.mode)?.description ?? "";
    this.setEnabled(this.enabled);
  }

  complete(force = false) {
    const text = this.ui.message.value.trimStart();
    if (this.composing || !this.enabled || !text.startsWith("/") || (!force && /\s/.test(text))) { this.close(); return; }
    const query = slashName(text) ?? "";
    this.items = this.commands.filter((command) => command.name.startsWith(query)).slice(0, 16);
    if (!this.items.length) { this.close(); return; }
    this.active = 0;
    this.navigated = false;
    this.ui["slash-list"].replaceChildren(...this.items.map((command, index) => {
      const option = this.render.node("button", "slash-option");
      option.type = "button";
      option.role = "option";
      option.id = `slash-option-${index}`;
      option.append(this.render.node("strong", "", `/${command.name}`), this.render.node("span", "", command.description));
      option.addEventListener("click", () => this.choose(command));
      return option;
    }));
    this.ui["slash-suggestions"].hidden = false;
    this.ui.message.setAttribute("aria-expanded", "true");
    this.highlight();
    this.position();
  }

  highlight() {
    for (const [index, option] of [...this.ui["slash-list"].children].entries()) option.setAttribute("aria-selected", String(index === this.active));
    const selected = this.ui["slash-list"].children[this.active];
    if (selected) {
      this.ui.message.setAttribute("aria-activedescendant", selected.id);
      selected.scrollIntoView({ block: "nearest" });
    } else this.ui.message.removeAttribute("aria-activedescendant");
  }

  choose(command) {
    this.ui.message.value = `/${command.name}${command.arguments ? " " : ""}`;
    this.ui.message.dispatchEvent(new Event("input", { bubbles: true }));
    this.close();
    this.ui.message.focus({ preventScroll: true });
    this.onResize();
  }

  position() {
    const panel = this.ui["slash-suggestions"];
    if (panel.hidden) return;
    const input = this.ui["message-form"].getBoundingClientRect();
    const width = Math.min(560, input.width);
    panel.style.width = `${width}px`;
    panel.style.left = `${input.left}px`;
    panel.style.top = `${Math.max((window.visualViewport?.offsetTop ?? 0) + 8, input.top - panel.offsetHeight - 6)}px`;
  }

  close() {
    this.ui["slash-suggestions"].hidden = true;
    this.ui.message.setAttribute("aria-expanded", "false");
    this.ui.message.removeAttribute("aria-activedescendant");
  }
}
