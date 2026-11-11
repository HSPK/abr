import { promptSyntaxError, visibleSlashCommands } from "../../../../extensions/copilot/input.mjs";
import type { Session } from "../../../../src/protocol.ts";
import type { UIElements } from "../../shared/dom.ts";
import { isRecord } from "../../shared/guards.ts";

export type InputMode = "auto" | "enqueue" | "immediate";
export type InputCapabilities = NonNullable<Session["capabilities"]["input"]>;
export interface InputCommand { name: string; description: string; usage?: string; arguments?: boolean }
export interface InputModeOption { value: InputMode; label: string; description?: string }
export interface InputSettings { modes: InputModeOption[]; commands: InputCommand[]; defaultMode?: InputMode; hint?: string }
interface InputSession { adapter?: Session["adapter"]; capabilities: { input?: InputCapabilities } }
interface InputView { suggestions(commands: InputCommand[]): void }
interface ComposerOptions {
  ui: UIElements;
  render: { createInputView(ui: UIElements, choose: (command: InputCommand) => void): InputView };
  onChange: () => void;
  onResize: () => void;
}

export function slashName(text: string) {
  const match = /^\s*\/([^\s]*)/.exec(text);
  return match ? match[1].toLowerCase() : null;
}

export const inputModes: Record<InputMode, InputModeOption> = {
  auto: { value: "auto", label: "Auto", description: "Use the extension's compatibility mode. Update older extensions for CLI-style sending." },
  enqueue: { value: "enqueue", label: "Queue next", description: "Explicitly queue this input in Copilot." },
  immediate: { value: "immediate", label: "Send now", description: "Start an idle session or steer active work, without cancelling it." },
};

export function validInputCapabilities(input: unknown): input is InputCapabilities | undefined {
  return input === undefined || (isRecord(input) &&
    Array.isArray(input.modes) && input.modes.length > 0 && input.modes.every((mode) => Object.hasOwn(inputModes, mode)) &&
    input.modes.includes(input.defaultMode) && Array.isArray(input.slashCommands) &&
    input.slashCommands.every((command: unknown) => isRecord(command) && typeof command.name === "string" &&
      typeof command.description === "string" && (command.usage === undefined || typeof command.usage === "string")));
}

export function inputOptions(session?: InputSession): InputSettings {
  const input = session?.capabilities.input;
  const legacy = session?.adapter === "extension" && !input;
  const modes: InputMode[] = input?.modes ?? ["auto"];
  const nativeSending = modes.includes("immediate");
  const presentedModes = nativeSending ? (["immediate", "enqueue"] as const).filter((mode) => modes.includes(mode)) : modes;
  return {
    modes: presentedModes.map((mode) => legacy ? { ...inputModes[mode], label: "Legacy send" } : inputModes[mode]),
    defaultMode: nativeSending ? "immediate" : input?.defaultMode ?? "auto",
    commands: visibleSlashCommands(input?.slashCommands ?? []).map((command) => ({ ...command, arguments: Boolean(command.usage?.includes(" ")) })),
    hint: legacy ? "Reload abr extension to enable all input modes." : "",
  };
}

export class InputComposer {
  declare ui: UIElements;
  declare render: ComposerOptions["render"];
  declare onChange: () => void;
  declare onResize: () => void;
  declare key: string | null;
  declare modes: InputModeOption[];
  declare commands: InputCommand[];
  declare items: InputCommand[];
  declare active: number;
  declare enabled: boolean;
  declare composing: boolean;
  declare navigated: boolean;
  declare view: InputView;
  declare signature?: string;
  declare defaultMode: InputMode;
  declare selectedMode: InputMode | undefined;
  declare hint: string;

  constructor({ ui, render, onChange, onResize }: ComposerOptions) {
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
    this.view = render.createInputView(ui, command => this.choose(command));
    ui["input-mode"].addEventListener("click", () => {
      this.selectedMode = this.mode === "enqueue" ? this.nonQueueMode : "enqueue";
      this.update(); onChange();
    });
    ui["input-mode-reset"].addEventListener("click", () => {
      this.selectedMode = this.defaultMode;
      this.update(); onChange();
    });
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
      if (event.target instanceof Node && !ui["slash-suggestions"].contains(event.target) && event.target !== ui.message) this.close();
    });
    window.addEventListener("resize", () => this.position());
    window.visualViewport?.addEventListener("resize", () => this.position());
    document.addEventListener("abr:layout", () => this.position());
  }

  configure(key: string, { modes, commands, defaultMode = "auto", hint = "" }: InputSettings, preferredMode?: InputMode) {
    const previous = key === this.key ? this.mode : preferredMode ?? defaultMode;
    const signature = JSON.stringify([key, modes, commands, previous, hint]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.key = key;
    this.modes = modes;
    this.defaultMode = defaultMode;
    this.commands = commands;
    this.hint = hint;
    this.selectedMode = previous;
    this.close();
    this.update();
  }

  get mode() { return this.selectedMode ?? this.defaultMode ?? "auto"; }
  get nonQueueMode() { return (["immediate", "auto"] as const).find(value => this.modes.some(mode => mode.value === value)); }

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

  setEnabled(enabled: boolean) {
    this.enabled = enabled;
    this.ui["input-mode"].setAttribute("aria-pressed", String(this.mode === "enqueue"));
    this.ui["input-mode"].disabled = !enabled ||
      (this.mode === "enqueue" ? !this.nonQueueMode : !this.modes.some(mode => mode.value === "enqueue")) ||
      slashName(this.ui.message.value) !== null;
    this.ui["input-mode-reset"].hidden = this.modes.some(mode => mode.value === this.mode);
    this.ui["input-mode-reset"].disabled = !enabled;
    if (!enabled) this.close();
  }

  update() {
    const error = this.error;
    this.ui["input-help"].textContent = error || this.hint;
    this.ui["input-help"].hidden = !error && !this.hint;
    this.ui.message.setAttribute("aria-invalid", String(Boolean(error)));
    this.ui["input-mode"].setAttribute("aria-description", "When selected, queue the next prompt. Otherwise send immediately.");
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
    this.view.suggestions(this.items);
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

  choose(command: InputCommand) {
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
