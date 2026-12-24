import { promptSyntaxError, visibleSlashCommands } from "../../../../extensions/copilot/input.mjs";
import type { Session } from "../../../../src/protocol.ts";
import { inputSyntax } from "../../../../src/shared/session-input.ts";
import type { UIElements } from "../../shared/dom.ts";

export type InputMode = "auto" | "enqueue" | "immediate";
export type InputCapabilities = NonNullable<Session["capabilities"]["input"]>;
export interface InputCommand { name: string; description: string; usage?: string; arguments?: boolean }
export interface InputModeOption { value: InputMode; label: string; description?: string }
export interface InputSettings { adapter?: Session["adapter"]; modes: InputModeOption[]; commands: InputCommand[]; defaultMode?: InputMode; hint?: string }
interface InputSession { adapter?: Session["adapter"]; capabilities: { input?: InputCapabilities } }
interface InputView { suggestions(commands: InputCommand[]): void }
interface CommandMatches { name: string; exact: boolean; items: InputCommand[] }
interface Draft {
  text: string;
  name: string | null;
  hasSpace: boolean;
  matches: CommandMatches | undefined;
  incomplete: boolean;
  syntaxError: string | undefined;
}
interface ComposerOptions {
  ui: UIElements;
  render: { createInputView(ui: UIElements, choose: (command: InputCommand) => void): InputView };
  onChange: (text: string, valid: boolean) => void;
  onResize: () => void;
}

class AcceptedSuggestionInput extends Event {}

const slashPrefix = /^\s*\/(\S*)/;
const suggestionLimit = 16;
export function slashName(text: string) {
  return slashPrefix.exec(text)?.[1].toLowerCase() ?? null;
}

function matchCommands(name: string, commands: InputCommand[], previous?: CommandMatches): CommandMatches {
  if (previous?.name === name) return previous;
  if (!name) return { name, exact: false, items: commands.slice(0, suggestionLimit) };
  // A capped list can omit even the exact command for a longer prefix.
  if (previous && previous.items.length < suggestionLimit && name.startsWith(previous.name)) commands = previous.items;
  const items: InputCommand[] = [];
  let exact = false;
  for (const command of commands) {
    if (command.name === name) exact = true;
    if (items.length < suggestionLimit && command.name.startsWith(name)) items.push(command);
  }
  return { name, exact, items };
}

function proseError(text: string, previous?: Draft) {
  if (text.startsWith("!")) return promptSyntaxError(text);
  // Only a token-leading @ and its next character affect expansion. Skip long
  // stretches of prose, but use one shared scan for dense runs of @ signs.
  let at = text.indexOf("@");
  for (let checked = 0; at !== -1; checked++, at = text.indexOf("@", at + 1)) {
    if (text.length <= 4096) return promptSyntaxError(text);
    if (checked === 16) {
      const valid = previous?.name === null && !previous.syntaxError ? previous.text.trimStart() : undefined;
      if (valid && valid.length > 4096 && text.length > valid.length && text.slice(0, valid.length) === valid) {
        // A valid prefix cannot end in a token-leading @. Keep the boundary
        // character and prevent the suffix from being parsed as a new prompt.
        return promptSyntaxError("x" + text.slice(valid.length - 1));
      }
      if (valid && text.length < valid.length && valid.startsWith(text)) {
        // Truncating valid prose can only expose a token-leading @ at EOF.
        return promptSyntaxError("x" + text.slice(-2));
      }
      return promptSyntaxError(text);
    }
    if (at && !/\s/u.test(text[at - 1])) continue;
    const error = promptSyntaxError(text.slice(at, at + 2));
    if (error) return error;
  }
}

function parseDraft(text: string, adapter: Session["adapter"], commands: InputCommand[], previous?: Draft): Draft {
  const body = text.trimStart();
  const syntax = inputSyntax(adapter, body);
  // Oversized drafts show a length error, but still need suggestions. Keep
  // one more character than the 64 allowed so truncation cannot fake a match.
  const prefix = syntax === "slash" ? slashPrefix.exec(text.length > 4096 ? body.slice(0, 66) : body) : null;
  const name = prefix?.[1].toLowerCase() ?? null;
  const hasSpace = prefix !== null && prefix[0].length < body.length;
  const matches = name === null ? undefined : matchCommands(name, commands, previous?.matches);
  return {
    text, name, hasSpace, matches,
    incomplete: !!matches && (!name || (!hasSpace && !matches.exact && matches.items.length > 0)),
    syntaxError: syntax === "copilot" ? proseError(body, previous) : undefined,
  };
}

export const inputModes: Record<InputMode, InputModeOption> = {
  auto: { value: "auto", label: "Auto", description: "Use the extension's compatibility mode. Update older extensions for CLI-style sending." },
  enqueue: { value: "enqueue", label: "Queue next", description: "Queue this input for the next turn." },
  immediate: { value: "immediate", label: "Send now", description: "Start an idle session or steer active work, without cancelling it." },
};

export function inputOptions(session?: InputSession): InputSettings {
  const input = session?.capabilities.input;
  const legacy = session?.adapter === "extension" && !input;
  const modes: InputMode[] = input?.modes ?? ["auto"];
  const nativeSending = modes.includes("immediate");
  const presentedModes = nativeSending ? (["immediate", "enqueue"] as const).filter((mode) => modes.includes(mode)) : modes;
  return {
    adapter: session?.adapter ?? "extension",
    modes: presentedModes.map((mode) => legacy ? { ...inputModes[mode], label: "Legacy send" } : inputModes[mode]),
    defaultMode: nativeSending ? "immediate" : input?.defaultMode ?? "auto",
    commands: visibleSlashCommands(input?.slashCommands ?? []).map((command) => ({ ...command, arguments: Boolean(command.usage?.includes(" ")) })),
    hint: legacy ? "Reload erga extension to enable all input modes." : "",
  };
}

export class InputComposer {
  declare ui: UIElements;
  declare render: ComposerOptions["render"];
  declare onChange: ComposerOptions["onChange"];
  declare onResize: () => void;
  declare key: string | null;
  private adapter: Session["adapter"] = "extension";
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
  private readonly anchorResize = new ResizeObserver(() => this.position());
  private scrolled = false;
  private suggestionsOpen: boolean;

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
    const panel = ui["slash-suggestions"];
    this.suggestionsOpen = !panel.hidden;
    panel.addEventListener("scroll", () => { this.scrolled = panel.scrollTop > 0; });
    const changed = (complete = false) => {
      const draft = this.draft;
      const valid = this.update(draft);
      if (complete) this.complete(false, draft);
      onChange(draft.text, valid);
    };
    ui["input-mode"].addEventListener("click", () => {
      this.selectedMode = this.mode === "enqueue" ? this.nonQueueMode : "enqueue";
      changed();
    });
    ui["input-mode-reset"].addEventListener("click", () => {
      this.selectedMode = this.defaultMode;
      changed();
    });
    ui.message.addEventListener("compositionstart", () => { this.composing = true; this.close(); });
    ui.message.addEventListener("compositionend", () => { this.composing = false; this.update(); });
    ui.message.addEventListener("input", event => changed(!(event instanceof AcceptedSuggestionInput)));
    ui.message.addEventListener("keydown", (event) => {
      if (this.composing || event.isComposing || event.keyCode === 229 || !this.suggestionsOpen) return;
      if (event.key === "Escape") { event.preventDefault(); this.close(); return; }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        this.navigated = true;
        const next = Math.max(0, Math.min(this.items.length - 1, this.active + (event.key === "ArrowDown" ? 1 : -1)));
        if (next !== this.active || (next === 0 && this.scrolled)) this.highlight(next);
      } else if ((event.key === "Tab" || (event.key === "Enter" && (this.incomplete || this.navigated))) &&
          !event.shiftKey && !event.ctrlKey && !event.metaKey && this.items[this.active]) {
        event.preventDefault();
        this.choose(this.items[this.active]);
      }
    });
    document.addEventListener("pointerdown", (event) => {
      if (this.suggestionsOpen && event.target !== ui.message && event.target instanceof Node && !panel.contains(event.target)) this.close();
    });
    window.addEventListener("resize", () => this.position());
    window.visualViewport?.addEventListener("resize", () => this.position());
    document.addEventListener("abr:layout", () => this.position());
  }

  configure(key: string, { adapter = "extension", modes, commands, defaultMode = "auto", hint = "" }: InputSettings, preferredMode?: InputMode) {
    const previous = key === this.key ? this.mode : preferredMode ?? defaultMode;
    const signature = JSON.stringify([key, adapter, modes, commands, previous, hint]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.key = key;
    this.adapter = adapter;
    this.modes = modes;
    this.defaultMode = defaultMode;
    this.commands = commands;
    this.parsed = undefined;
    this.hint = hint;
    this.selectedMode = previous;
    this.close();
    if (this.items.length) {
      this.active = 0;
      this.items = [];
      this.view.suggestions(this.items);
    }
    this.update();
  }

  get mode() { return this.selectedMode ?? this.defaultMode ?? "auto"; }
  get nonQueueMode() { return (["immediate", "auto"] as const).find(value => this.modes.some(mode => mode.value === value)); }

  private parsed?: Draft;
  private get draft() {
    const text = this.ui.message.value;
    if (this.parsed?.text !== text) this.parsed = parseDraft(text, this.adapter, this.commands, this.parsed);
    return this.parsed;
  }

  get incomplete() { return this.draft.incomplete; }

  get valid() {
    const draft = this.draft;
    return !draft.incomplete && !this.errorFor(draft);
  }

  get error() { return this.errorFor(this.draft); }

  private errorFor({ text, name, syntaxError, incomplete, matches }: Draft) {
    if (text.length > 65536) return "Message exceeds 65,536 characters. Shorten it before sending.";
    if (name === null) return syntaxError ||
      (this.modes.some((mode) => mode.value === this.mode) ? "" : "This mode is unavailable. Choose another input mode.");
    if (text.length > 4096) return "Slash commands must be at most 4,096 characters.";
    if (this.adapter !== "extension" && !matches?.exact && !matches?.items.length) {
      return "Command not available remotely. Start with \\/ to send a literal slash.";
    }
    if (!incomplete && !matches?.exact) return `/${name.slice(0, 64)} is not available remotely. Use the local Copilot terminal.`;
    return "";
  }

  private renderedMode?: { modes: InputModeOption[]; mode: InputMode; slash: boolean };
  setEnabled(enabled: boolean, slash = this.draft.name !== null) {
    const previous = this.renderedMode;
    if (enabled === this.enabled && previous?.modes === this.modes && previous.mode === this.mode && previous.slash === slash) return;
    this.renderedMode = { modes: this.modes, mode: this.mode, slash };
    this.enabled = enabled;
    const mode = this.ui["input-mode"], reset = this.ui["input-mode-reset"];
    const pressed = String(this.mode === "enqueue");
    if (mode.getAttribute("aria-pressed") !== pressed) mode.setAttribute("aria-pressed", pressed);
    const disabled = !enabled || slash ||
      (this.mode === "enqueue" ? !this.nonQueueMode : !this.modes.some(mode => mode.value === "enqueue"));
    if (mode.disabled !== disabled) mode.disabled = disabled;
    const hideReset = this.modes.some(mode => mode.value === this.mode);
    if (reset.hidden !== hideReset) reset.hidden = hideReset;
    if (reset.disabled === enabled) reset.disabled = !enabled;
    if (!enabled) this.close();
  }

  private feedback?: { message: string; invalid: boolean };
  update(draft = this.draft) {
    const error = this.errorFor(draft), message = error || this.hint, invalid = Boolean(error);
    if (!this.feedback || this.feedback.message !== message || this.feedback.invalid !== invalid) {
      const help = this.ui["input-help"];
      if (help.textContent !== message) help.textContent = message;
      if (help.hidden !== !message) help.hidden = !message;
      if (this.feedback?.invalid !== invalid) this.ui.message.setAttribute("aria-invalid", String(invalid));
      this.feedback = { message, invalid };
    }
    this.setEnabled(this.enabled, draft.name !== null);
    return !draft.incomplete && !invalid;
  }

  complete(force = false, { matches, hasSpace } = this.draft) {
    if (this.composing || !this.enabled || !matches?.items.length || (!force && hasSpace)) { this.close(); return; }
    this.navigated = false;
    const panel = this.ui["slash-suggestions"];
    const opening = !this.suggestionsOpen;
    if (opening) this.position(true);
    const changed = matches.items !== this.items && (matches.items.length !== this.items.length ||
      matches.items.some((command, index) => command !== this.items[index]));
    if (changed) {
      // The view keeps option slots by index until configure() clears them.
      const options = this.ui["slash-list"].children;
      const initialized = options.length;
      this.items = matches.items;
      this.view.suggestions(this.items);
      for (let i = initialized; i < options.length; i++) options[i].setAttribute("aria-selected", String(i === 0));
    }
    if (opening) {
      this.suggestionsOpen = true;
      panel.hidden = false;
      this.ui.message.setAttribute("aria-expanded", "true");
      this.anchorResize.observe(this.ui["message-form"]);
    }
    if (opening || this.active !== 0 || this.scrolled) this.highlight(0);
  }

  private highlight(index: number) {
    const options = this.ui["slash-list"].children;
    if (index !== this.active) {
      options[this.active]?.setAttribute("aria-selected", "false");
      options[index]?.setAttribute("aria-selected", "true");
    }
    this.active = index;
    const selected = options[index];
    if (selected) {
      if (this.ui.message.getAttribute("aria-activedescendant") !== selected.id) this.ui.message.setAttribute("aria-activedescendant", selected.id);
      if (index) selected.scrollIntoView({ block: "nearest" });
      else if (this.scrolled) {
        this.ui["slash-suggestions"].scrollTop = 0;
        this.scrolled = false;
      }
    } else this.ui.message.removeAttribute("aria-activedescendant");
  }

  choose(command: InputCommand) {
    this.ui.message.value = `/${command.name}${command.arguments ? " " : ""}`;
    this.close();
    this.ui.message.dispatchEvent(new AcceptedSuggestionInput("input", { bubbles: true }));
    this.ui.message.focus({ preventScroll: true });
    this.onResize();
  }

  position(opening = false) {
    if (!opening && !this.suggestionsOpen) return;
    const panel = this.ui["slash-suggestions"];
    const input = this.ui["message-form"].getBoundingClientRect();
    const width = `${Math.min(560, input.width)}px`, left = `${input.left}px`;
    // Anchor the bottom edge so filtering never needs to measure the new list.
    const bottom = `${window.innerHeight - input.top + 6}px`;
    const available = `${Math.max(0, input.top - (window.visualViewport?.offsetTop ?? 0) - 14)}px`;
    if (panel.style.width !== width) panel.style.width = width;
    if (panel.style.left !== left) panel.style.left = left;
    if (panel.style.bottom !== bottom) panel.style.bottom = bottom;
    if (panel.style.getPropertyValue("--slash-space") !== available) panel.style.setProperty("--slash-space", available);
  }

  close() {
    if (!this.suggestionsOpen) return;
    this.suggestionsOpen = false;
    this.anchorResize.disconnect();
    this.ui["slash-suggestions"].hidden = true;
    this.ui.message.setAttribute("aria-expanded", "false");
    this.ui.message.removeAttribute("aria-activedescendant");
  }
}
