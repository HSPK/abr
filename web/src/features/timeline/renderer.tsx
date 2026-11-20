import { For, Show, createEffect, createMemo, createRoot, createSignal, createSelector, on, type Accessor, type Setter } from "solid-js";
import { render as mount } from "solid-js/web";
import { marked, Marked } from "marked";
import DOMPurify from "dompurify";
import { cleanText, eventCategory, messageText, messageSpeaker, lifecycleEvent, findLiteralMatches, toolFieldFilename, messageReadState } from "../../domain/model.ts";
import type { AgentRecord, Session, TimelineItem, UserMessageItem } from "../../domain/model.ts";
import { BoundedCache } from "./state.ts";
import { automaticInput, type AutomaticInput } from "./automatic-input.ts";
import "./automatic-input.css";
import { ImageMessage } from "./message-images.tsx";
import type { ReadMessageImage } from "./message-image-cache.ts";
import { messageImages } from "../../../../extensions/copilot/message-images.mjs";
import { Button, Icon, Modal } from "../../components/index.tsx";
import { CompactNotice } from "../../components/compact-notice.tsx";
import { openContextMenu } from "../../shared/menu-trigger.ts";
import { openDialog, closeDialog, dialogOpen, onDialogClose } from "../../app/state.ts";
import type { UIElements } from "../../shared/dom.ts";
import { RunningMark } from "./running-mark.tsx";
import { Tabs } from "@kobalte/core/tabs";
import { formatDuration, formatTimestamp } from "../../shared/format.ts";
import { copyText } from "../../shared/clipboard.ts";
import { commandId } from "../../shared/command-id.ts";
import { renderCitations } from "./citations.ts";
import { localFileReference } from "../../../../src/local-report-protocol.ts";
import { AvatarCache } from "./avatar-cache.ts";
import { MessageAvatar } from "./message-avatar.tsx";
import { mathExtension, plainMathParts, FORMULAS_PER_MESSAGE, type Formula, type FormulaFormat } from "./math-syntax.ts";
import { MathFormula, formulaFor, exportFormula } from "./math.tsx";

export interface RendererOptions {
  localLink?: (sessionId: string, href: string) => string | null;
  readImage?: ReadMessageImage;
  running?: () => boolean;
  onToolOpen?: (entry: TimelineItem, force?: boolean) => void;
  onToolRead?: (entry: TimelineItem, force?: boolean) => void;
  onToolClose?: () => void;
  onMessageRetry?: (entry: TimelineItem) => void;
}
export interface UserMessageMarker extends UserMessageItem { time: { label: string; dateTime?: string } }
export interface MarkerHandlers {
  jump: (sequence: number) => void;
  preview: (button: HTMLButtonElement, item: UserMessageMarker) => void;
  hide: () => void;
}
interface RowRoot<T> { update: Setter<T>; dispose: () => void; read: Accessor<T> }
type ToolField = "arguments" | "output" | "error";
const toolFields: ToolField[] = ["arguments", "output", "error"];
type SlashCommand = NonNullable<Session["capabilities"]["input"]>["slashCommands"][number];
type EntryProps = { entry: TimelineItem };
export type Renderer = ReturnType<typeof createRenderer>;

export function createRenderer(getSecret: () => string, notify: (message: string) => void, { onToolOpen, onToolRead, onToolClose, onMessageRetry, readImage, localLink, running = () => false }: RendererOptions = {}) {
  const safe = (value: unknown) => cleanText(value, getSecret());
  const roots = new WeakMap<HTMLElement, RowRoot<TimelineItem>>();
  const markerRoots = new WeakMap<HTMLElement, RowRoot<UserMessageMarker>>();
  const avatars = new AvatarCache();
  const toolWidths = new BoundedCache<string, number>(256);
  const expandedNotices = new BoundedCache<string, boolean>(128);
  const [runningEntry, setRunningEntry] = createSignal<string | null>(null);
  const isRunningEntry = createSelector(() => running() ? runningEntry() : null);
  const senderTime = new Intl.DateTimeFormat(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const [detail, setDetail] = createSignal<TimelineItem | null>(null);
  const [searchField, setSearchField] = createSignal<ToolField | null>(null);
  const [detailTab, setDetailTab] = createSignal("details");
  const toolDataVisible = () => dialogOpen("tool-dialog") && detailTab() === "content";
  const [query, setQuery] = createSignal("");
  const [matchIndex, setMatchIndex] = createSignal(0);
  let detailOpener: HTMLElement | null = null;
  let detailOriginKey: string | null = null;
  let restoreToolFocus = true;
  let measureContext: CanvasRenderingContext2D | null | undefined;
  let measureFont: string | null = null;
  let toolDialog: HTMLElement | null = null;
  let findInput: HTMLInputElement | undefined;
  let findMark: HTMLElement | undefined;

  function node<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, value?: unknown): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined) element.textContent = safe(value);
    return element;
  }
  async function copy(value: unknown, label = "Copied to clipboard", announce = notify) {
    try { await copyText(safe(value)); }
    catch { announce("Clipboard access was denied. Select and copy the text manually."); return; }
    announce(label);
  }
  async function copyFormula(formula: Formula, format: FormulaFormat) {
    let value: string;
    try { value = await exportFormula(formula, format); }
    catch { notify("Formula could not be exported. Copy LaTeX to preserve its source."); return; }
    await copy(value, `Formula copied as ${format === "latex" ? "LaTeX" : format === "markdown" ? "Markdown" : format === "mathml" ? "MathML" : "HTML"}`);
  }
  function plainMessage(text: string) {
    return plainMathParts(text).map(part => typeof part === "string" ? part : <MathFormula formula={part} />);
  }
  function markdown(value: unknown, citations?: unknown, sessionId?: string) {
    const tableSources = new Map<string, string>();
    const mathSources = new Map<string, Formula>();
    const parser = new Marked(mathExtension(formula => {
      if (mathSources.size >= FORMULAS_PER_MESSAGE) return `<code>${formula.latex.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</code>`;
      const id = commandId();
      mathSources.set(id, formula);
      return `<span data-abr-math="${id}"></span>`;
    }));
    const renderer = new marked.Renderer();
    renderer.table = function (token) {
      const id = commandId();
      tableSources.set(id, token.raw.trim());
      return marked.Renderer.prototype.table.call(this, token).replace("<table>", `<table data-abr-table="${id}">`);
    };
    const fragment = DOMPurify.sanitize(parser.parse(safe(value), { async: false, gfm: true, renderer }), {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: ["p", "br", "strong", "em", "del", "a", "pre", "code", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "hr", "table", "thead", "tbody", "tr", "th", "td", "span"],
      ALLOWED_ATTR: ["href", "title", "start", "data-abr-table", "data-abr-math"],
      ALLOWED_URI_REGEXP: /^(?:(?:https?|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
    });
    for (const placeholder of fragment.querySelectorAll("[data-abr-math]")) {
      const formula = mathSources.get(placeholder.getAttribute("data-abr-math") ?? "");
      placeholder.removeAttribute("data-abr-math");
      if (formula) {
        const element = <MathFormula formula={formula} />;
        if (element instanceof HTMLElement) placeholder.replaceWith(element);
      }
    }
    renderCitations(fragment, citations, safe(value).length, safe);
    for (const anchor of fragment.querySelectorAll("a")) {
      try {
        const href = anchor.getAttribute("href");
        const local = href && localFileReference(href);
        const destination = local ? sessionId && localLink?.(sessionId, href!) : href;
        const url = destination && new URL(destination, location.origin);
        if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
          anchor.replaceWith(document.createTextNode(anchor.textContent ?? "")); continue;
        }
        anchor.href = url.href;
        if (local) { anchor.classList.add("local-report-link"); anchor.title = `Open local file: ${local.path}`; }
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.referrerPolicy = "no-referrer";
      } catch { anchor.replaceWith(document.createTextNode(anchor.textContent ?? "")); }
    }
    for (const pre of fragment.querySelectorAll("pre")) {
      const wrapper = node("div", "code-block");
      pre.replaceWith(wrapper);
      const toolbar = <div class="code-toolbar"><span>Code</span><button type="button" class="copy-button" onClick={() => copy(pre.textContent, "Code copied")}>Copy code</button></div>;
      if (toolbar instanceof HTMLElement) wrapper.append(toolbar, pre);
    }
    for (const table of fragment.querySelectorAll("table")) {
      const source = tableSources.get(table.getAttribute("data-abr-table") ?? "");
      table.removeAttribute("data-abr-table");
      const wrapper = node("div", "markdown-table");
      table.replaceWith(wrapper);
      const button = <button type="button" class="copy-button table-copy" aria-label="Copy table" title="Copy table as Markdown"
        onClick={() => {
          if (source !== undefined) { void copy(source, "Table copied"); return; }
          const rows = [...table.rows].map(row => `| ${[...row.cells].map(cell =>
            (cell.textContent ?? "").trim().replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>")).join(" | ")} |`);
          if (rows.length) rows.splice(1, 0, `| ${[...table.rows[0]!.cells].map(() => "---").join(" | ")} |`);
          void copy(rows.join("\n"), "Table copied");
        }}><Icon name="copy" /></button>;
      if (button instanceof HTMLElement) wrapper.append(table, button);
    }
    return [...fragment.childNodes];
  }
  function toolWidth(name: string) {
    const cached = toolWidths.get(name);
    if (cached !== undefined) return cached;
    measureContext ??= document.createElement("canvas").getContext("2d");
    if (!measureContext) throw new Error("Tool text measurement is unavailable");
    if (!measureFont) {
      measureFont = `500 11px ${getComputedStyle(document.documentElement).fontFamily}`;
      measureContext.font = measureFont;
    }
    const width = Math.ceil(measureContext.measureText(safe(name)).width) + 16;
    toolWidths.set(name, width);
    return width;
  }
  function clearToolMeasurements() { toolWidths.clear(); measureFont = null; }

  function Speaker(props: EntryProps) {
    const speaker = () => props.entry.speaker ?? messageSpeaker(props.entry);
    const time = () => {
      const date = new Date(props.entry.event.timestamp);
      return Number.isFinite(date.valueOf()) ? senderTime.format(date) : "Time unavailable";
    };
    return <><MessageAvatar speaker={speaker()} cache={avatars} safe={safe} /><div class="event-header"><div class="sender-line">
      <h3 class="event-label">{safe(speaker().name)}</h3>
      <time dateTime={props.entry.event.timestamp}>{time()}</time>
      <Show when={props.entry.localStatus}><span class="local-message-status" role="status" data-command-id={props.entry.localCommandId}>{props.entry.localStatus}</span></Show>
      <Show when={props.entry.localDeliveryUnconfirmed}><span class="local-message-error" role="status" title="Delivery unconfirmed" data-command-id={props.entry.localCommandId}>
        <Icon name="info" /><span class="visually-hidden">Delivery unconfirmed</span>
      </span></Show>
    </div><Show when={props.entry.event.type === "user.message" && !props.entry.isUserMessage}><span class="agent-label">Agent input</span></Show></div></>;
  }
  function Notice(props: EntryProps & { input: AutomaticInput; timestamp?: string }) {
    return <CompactNotice kind={props.input.kind} label={props.input.label} title={props.input.preview} body={props.input.body}
      open={expandedNotices.peek(props.entry.key) === true} onToggle={open => expandedNotices.set(props.entry.key, open)}>
      <Show when={props.timestamp}>{timestamp => <time dateTime={timestamp()}>{new Date(timestamp()).toLocaleTimeString()}</time>}</Show>
    </CompactNotice>;
  }
  function Message(props: EntryProps) {
    let touch: { id: number; x: number; y: number } | null = null;
    const assistant = () => props.entry.event.type === "assistant.message";
    const content = createMemo(() => safe(props.entry.messageText ?? messageText(props.entry.event.data)));
    const rendered = createMemo(() => assistant() ? markdown(content(), props.entry.event.data.citations, props.entry.event.sessionId) :
      plainMessage(content()));
    const automatic = createMemo(() => props.entry.isUserMessage ? automaticInput(content()) : undefined);
    const notification = () => automatic()?.kind === "notification";
    const showHeader = () => !notification() && (!assistant() || props.entry.showAssistantHeader !== false);
    const context = () => props.entry.ownerAgent?.description ?? props.entry.event.data.agentDescription;
    const readState = () => messageReadState(props.entry, content().length);
    return <article class={`event ${assistant() ? "assistant" : props.entry.isUserMessage ? "user" : "agent-message"}${notification() ? " compact-notification" : !showHeader() ? " continuation" : ""}${props.entry.activeAnchor ? " user-anchor-active" : ""}`}
      data-sequence={props.entry.sequence} data-entry-key={props.entry.key}
      data-speaker={assistant() ? props.entry.event.data.agentId ? "subagent" : "copilot" : props.entry.isUserMessage ? "user" : "agent"}
      data-user-message={props.entry.isUserMessage ? "true" : undefined}
      onPointerDown={event => {
        touch = event.isPrimary && ["touch", "pen"].includes(event.pointerType) ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
      }}
      onPointerMove={event => {
        if (touch && event.pointerId === touch.id && Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 10) touch = null;
      }}
      onPointerCancel={() => { touch = null; }}
      onContextMenu={() => { touch = null; }}
      onClick={event => {
        const tapped = touch !== null;
        touch = null;
        if (!tapped || event.defaultPrevented || !(event.target instanceof Element) ||
            event.target.closest("a[href],button,input,textarea,select,summary,[contenteditable=true]")) return;
        const selection = getSelection();
        if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
        event.stopPropagation();
        openContextMenu(event.target.closest<HTMLElement>(".math-formula") ?? event.currentTarget, { x: event.clientX, y: event.clientY });
      }}>
      <Show when={showHeader()}><Speaker entry={props.entry} /></Show>
      <Show when={context() && !props.entry.ownerAgent?.toolCallId && showHeader()}><p class="subagent-context">{safe(context())}</p></Show>
      <Show when={automatic()} fallback={<Show when={assistant()} fallback={
        <Show when={readImage && messageImages(props.entry.event.data).length} fallback={<pre class="event-content">{rendered()}</pre>}>
          <ImageMessage entry={props.entry} text={props.entry.event.data.content === "" ? "" : content()} renderText={plainMessage} read={readImage!} />
        </Show>}><div class="markdown">{rendered()}</div></Show>}>
        {input => <Notice entry={props.entry} input={input()} />}
      </Show>
      <Show when={isRunningEntry(props.entry.key)}><span class="message-running"><RunningMark /></span></Show>
      <Show when={readState()}>{state => <><p class="field-help message-load-note" data-state={state().state}>{state().message}</p>
        <Show when={state().retry && onMessageRetry}><button type="button" class="button text-button compact message-detail-retry" onClick={() => onMessageRetry?.(props.entry)}>Retry message</button></Show></>}</Show>
    </article>;
  }
  function Task(props: EntryProps) {
    const name = () => props.entry.agentTask?.label ?? props.entry.tool?.toolName;
    const status = () => props.entry.agentTask?.state ?? props.entry.tool?.status;
    return <div class={`activity-entry tool-call${props.entry.agentTask ? " subagent-task" : ""}`} data-sequence={props.entry.sequence} data-entry-key={props.entry.key}
      data-agent-id={props.entry.agentTask?.id} data-agent-status={props.entry.agentTask?.state}
      data-tool-call-id={props.entry.agentTask ? undefined : props.entry.tool?.toolCallId}
      data-tool-status={props.entry.agentTask ? undefined : props.entry.tool?.status} data-tool-color="neutral">
      <button class="tool-badge" type="button" aria-haspopup="dialog" aria-controls="tool-dialog" data-detail-trigger="true"
        aria-label={`${safe(name())}, ${safe(status())}${props.entry.agentTask ? ". Task details" : props.entry.ownerAgent ? `, ${safe(props.entry.ownerAgent.label)}` : ""}`}
        aria-expanded={dialogOpen("tool-dialog") && detailOriginKey === props.entry.key}
        onClick={event => {
          const item = props.entry.agentTask && props.entry.launchTool
            ? { ...props.entry.launchTool, agentTask: props.entry.agentTask, revision: `${props.entry.launchTool.revision}:task-${props.entry.agentTask.version}` }
            : props.entry;
          detailOpener = event.currentTarget;
          restoreToolFocus = true;
          detailOriginKey = props.entry.key;
          setSearchField(null); setDetailTab("details"); setQuery(""); setMatchIndex(0);
          setDetail(item);
          openDialog("tool-dialog");
          toolDialog = document.getElementById("tool-dialog");
          document.getElementById("tool-dialog-close")?.focus();
          onToolOpen?.(item);
        }}><strong class="tool-name">{safe(name())}</strong></button>
      <Show when={isRunningEntry(props.entry.key)}><RunningMark /></Show>
    </div>;
  }
  function Activity(props: EntryProps) {
    const data = () => props.entry.event;
    const permission = () => /permission|user_input/.test(data().type);
    const info = () => lifecycleEvent(data());
    const failed = () => info()?.quiet === false || /error|failure/.test(data().type) || data().data.success === false;
    const description = () => permission() ? "Respond in the local Copilot terminal. Remote permission approval is not enabled." :
      ["toolName", "toolCallId", "success", "status", "message", "errorType", "kind", "requestId", "permissionRequest", "aborted", "shutdownType", "errorReason", "title"]
        .filter(key => data().data[key] !== undefined).map(key => `${key}: ${safe(data().data[key])}`).join("\n") || "No additional event metadata.";
    return <article class={`event activity-entry compact-notification${permission() ? " permission" : failed() ? " error" : ""}`}
      data-sequence={props.entry.sequence} data-entry-key={props.entry.key}>
      <Notice entry={props.entry} timestamp={data().timestamp} input={{ kind: "notification", label: "Notification",
        preview: permission() ? "Needs local handling" : info()?.label ?? data().type, body: description() }} />
    </article>;
  }
  function event(entry: TimelineItem, existing?: HTMLElement | null): HTMLElement {
    const previous = existing && roots.get(existing);
    if (previous) { previous.update(() => entry); return existing; }
    return createRoot(dispose => {
      const [item, update] = createSignal(entry);
      const element = entry.speakerHeader
        ? <article class="speaker-row" data-entry-key={item().key} data-sequence={item().sequence} data-agent-id={item().speaker?.agentId}><Speaker entry={item()} /></article>
        : entry.agentTask || entry.tool ? <Task entry={item()} /> : eventCategory(entry.event) === "activity" ? <Activity entry={item()} /> : <Message entry={item()} />;
      if (!(element instanceof HTMLElement)) { dispose(); throw new Error("Timeline row did not render an HTML element"); }
      roots.set(element, { update, dispose, read: item });
      return element;
    });
  }
  function disposeEvent(element: HTMLElement | null) {
    if (!element) return;
    roots.get(element)?.dispose(); roots.delete(element);
    markerRoots.get(element)?.dispose(); markerRoots.delete(element);
  }
  function messageFor(element: Element | null) {
    if (!(element instanceof HTMLElement)) return null;
    const entry = roots.get(element)?.read?.();
    if (!entry || !["assistant.message", "user.message"].includes(entry.event.type)) return null;
    return safe(entry.messageText ?? messageText(entry.event.data));
  }
  function messageTarget(element: HTMLElement) {
    const entry = roots.get(element)?.read();
    if (!entry?.isUserMessage || entry.localCommandId || entry.event.type !== "user.message" ||
        entry.event.data.agentId || entry.event.data.parentToolCallId) return undefined;
    const text = messageFor(element) ?? "";
    if (automaticInput(text)) return undefined;
    return { sessionId: entry.event.sessionId, eventId: entry.event.id, text,
      editable: text.length > 0 && text.length <= 65536 && !entry.event.data.contentTruncated && !entry.event.data.contentRedacted &&
        !entry.event.data.attachmentCount && !messageImages(entry.event.data).length };
  }

  function createInputView(ui: UIElements, choose: (command: SlashCommand) => void) {
    const [suggestions, setSuggestions] = createSignal<SlashCommand[]>([]);
    mount(() => <For each={suggestions()}>{(command, index) =>
      <Button class="slash-option" role="option" id={`slash-option-${index()}`} onClick={() => choose(command)}>
        <strong>/{command.name}</strong><span>{command.description}</span>
      </Button>
    }</For>, ui["slash-list"]);
    return { suggestions: setSuggestions };
  }
  function marker(item: UserMessageMarker, existing: HTMLElement | undefined | null, handlers: MarkerHandlers): HTMLElement {
    const previous = existing && markerRoots.get(existing);
    if (previous) { previous.update(() => item); return existing; }
    return createRoot(dispose => {
      const [current, update] = createSignal(item);
      let button!: HTMLButtonElement;
      const element = <button ref={button} type="button" class="message-marker" data-user-sequence={current().sequence}
        aria-label={`Jump to user message: ${safe(current().preview)} (${current().time.label})`}
        onClick={() => handlers.jump(current().sequence)}
        onPointerEnter={event => { if (event.pointerType !== "touch") handlers.preview(button, current()); }}
        onPointerLeave={handlers.hide} onFocus={() => handlers.preview(button, current())} onBlur={handlers.hide}>
        <time class="marker-time" dateTime={current().time.dateTime}>{current().time.label}</time><span class="marker-preview">{safe(current().preview)}</span>
      </button>;
      if (!(element instanceof HTMLElement)) { dispose(); throw new Error("Message marker did not render an HTML element"); }
      markerRoots.set(element, { update, dispose, read: current });
      return element;
    });
  }

  function closeFind() {
    const field = searchField();
    setSearchField(null); setQuery(""); setMatchIndex(0);
    toolDialog?.querySelector<HTMLElement>(`[data-tool-field="${field}"] .tool-field-find`)?.focus({ preventScroll: true });
  }
  function revealMatch() {
    if (!findMark?.isConnected) return;
    const pre = findMark.parentElement;
    const bounds = findMark.getBoundingClientRect();
    if (pre) pre.scrollTop += bounds.top - pre.getBoundingClientRect().top - (pre.clientHeight - bounds.height) / 2;
    const body = document.getElementById("tool-dialog-body");
    if (body) {
      const visible = body.getBoundingClientRect(), selected = findMark.getBoundingClientRect();
      if (selected.top < visible.top || selected.bottom > visible.bottom) body.scrollTop += selected.top - visible.top - (visible.height - selected.height) / 2;
    }
  }
  const searchedValue = () => { const field = searchField(); return field ? detail()?.tool?.[field] : undefined; };
  const searchText = createMemo(() => searchField() ? safe(searchedValue() ?? "") : "");
  const matches = createMemo(() => findLiteralMatches(searchText(), query()));
  const selectedMatch = () => matches()[Math.min(matchIndex(), matches().length - 1)];
  function moveMatch(direction: number) {
    if (!matches().length) return;
    setMatchIndex((matchIndex() + direction + matches().length) % matches().length);
    revealMatch();
  }
  function Field(props: { field: ToolField; title: string }) {
    const content = createMemo(() => safe(detail()?.tool?.[props.field] ?? ""));
    const [feedback, setFeedback] = createSignal("");
    createEffect(on(content, () => setFeedback(""), { defer: true }));
    const active = () => searchField() === props.field;
    const lines = () => content() ? content().split("\n").length : 0;
    const match = () => active() ? selectedMatch() : null;
    let pre!: HTMLPreElement;
    createEffect(() => {
      const selected = match();
      content();
      if (selected) queueMicrotask(() => {
        if (pre?.isConnected && active() && findMark?.parentElement === pre) revealMatch();
      });
    });
    async function copyField() {
      const value = content();
      setFeedback("");
      await copy(value, `${props.title} copied`, message => {
        if (pre.isConnected && content() === value) setFeedback(message);
      });
    }
    function save() {
      const link = node("a");
      let url: string | undefined;
      try {
        link.download = toolFieldFilename(detail()?.tool?.toolCallId ?? "", props.field);
        url = URL.createObjectURL(new Blob([content()], { type: "text/plain;charset=utf-8" }));
        link.href = url;
        link.click();
        setFeedback(`${props.title} download requested`);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
        setFeedback("The browser could not start the download. Use Copy to keep the text.");
      } finally { if (url) { const downloadUrl = url; setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000); } }
    }
    return <section class="tool-field" data-tool-field={props.field}>
      <div class="tool-field-heading"><h4>{props.title}</h4><span class="tool-field-meta">{lines()} {lines() === 1 ? "line" : "lines"}</span><div class="tool-field-actions">
        <Button class="button text-button compact tool-field-find" aria-label={`Find in ${props.field}`} onClick={() => {
          setSearchField(props.field); setQuery(""); setMatchIndex(0);
          findInput?.focus({ preventScroll: true });
        }}>Find</Button>
        <Button class="button text-button compact tool-field-save" aria-label={`Save ${props.field} as text`} onClick={save}>Save</Button>
        <Button class="button text-button compact tool-field-copy" aria-label={`Copy ${props.field}`} onClick={copyField}>Copy</Button>
      </div></div>
      <p class="field-help tool-copy-feedback" role="status" hidden={!feedback()}>{feedback()}</p>
      <pre ref={pre} tabIndex="0" aria-label={`${props.title} content`}><Show when={match()} fallback={content()}>{found =>
        <>{content().slice(0, found().start)}<mark ref={findMark} class="tool-find-match">{content().slice(found().start, found().end)}</mark>{content().slice(found().end)}</>
      }</Show></pre>
    </section>;
  }
  function AgentDetails(props: { agent: AgentRecord }) {
    const fields = () => [
      ["Agent", props.agent.id || "Unknown"], ["Type", props.agent.agentType], ["Parent agent", props.agent.parentId], ["Launch call", props.agent.toolCallId],
      ["Model", props.agent.model], ["Mode", props.agent.executionMode], ["Context", props.agent.contextTier], ["Reasoning effort", props.agent.reasoningEffort],
      ["Conversation", typeof props.agent.multiTurn === "boolean" ? props.agent.multiTurn ? "Multi-turn" : "Single-turn" : undefined],
      ["Resumable", typeof props.agent.resumable === "boolean" ? props.agent.resumable ? "Yes" : "No" : undefined],
      ["Started", props.agent.startedAt], ["Finished", props.agent.endedAt],
    ].filter(([, value]) => value);
    return <div class="agent-detail"><div class="agent-detail-heading"><strong>{props.agent.label}</strong><span class="badge">{props.agent.state}</span></div>
      <Show when={props.agent.description}><p class="field-help">{safe(props.agent.description)}</p></Show>
      <dl class="agent-metadata"><For each={fields()}>{([label, value]) => <><dt>{label}</dt><dd>{safe(value)}</dd></>}</For></dl>
      <Show when={props.agent.error}><pre class="tool-identifiers">{safe(props.agent.error)}</pre></Show>
    </div>;
  }
  function toolWarnings() {
    const tool = detail()?.tool;
    if (!tool) return "";
    const warnings = [];
    if (tool.detailLoading) warnings.push("Loading recorded tool details…");
    else if (tool.detailError) warnings.push(tool.detailError);
    else if (tool.detailsCaptured === false) warnings.push("Tool detail reading is disabled on this machine. Enable it with abr extension details on, then retry.");
    else if (tool.arguments === undefined && tool.output === undefined && tool.error === undefined) warnings.push("No input or output details were recorded for this call.");
    if (tool.detailsTruncated) warnings.push("Details were truncated at the capture limit.");
    if (tool.detailsRedacted) warnings.push("Sensitive values were redacted.");
    return warnings.join(" ");
  }
  function ToolOverview() {
    const fields = () => {
      const tool = detail()?.tool ?? {};
      const values: [string, unknown][] = [
        ["Name", tool.toolName ?? "Not recorded"], ["Status", tool.status ?? "Not recorded"],
        ["Call ID", tool.toolCallId ?? "Not recorded"],
        ["Started", formatTimestamp(tool.startedAt) || "Not recorded"],
        ["Finished", formatTimestamp(tool.endedAt) || (tool.status === "Running" ? "In progress" : "Not recorded")],
        ["Duration", formatDuration(tool.durationMs) || "Not recorded"],
        ["Parent call", tool.parentToolCallId], ["Agent", tool.agentId],
        ["MCP server", tool.mcpServerName], ["MCP tool", tool.mcpToolName],
      ];
      return values.filter(([, value]) => value !== undefined);
    };
    return <dl class="tool-overview"><For each={fields()}>{([label, value]) => <div class="tool-meta-field" data-wide={label === "Call ID"}>
      <dt>{label}</dt><dd class={label === "Status" ? "tool-status" : label === "Duration" ? "tool-duration" : label === "Call ID" ? "tool-identifier" : undefined}>{safe(value)}</dd>
    </div>}</For></dl>;
  }
  function agentProfiles() {
    const entry = detail();
    const profiles = entry?.agentTask ? [entry.agentTask] : entry?.spawnedAgents?.length ? entry.spawnedAgents : entry?.ownerAgent ? [entry.ownerAgent] : [];
    return profiles.map(profile => ({ ...profile }));
  }
  const host = document.createElement("div");
  document.body.append(host);
  mount(() => <Tabs class="tool-tabs" value={detailTab()} onChange={value => {
    setDetailTab(value); setSearchField(null); setQuery(""); setMatchIndex(0);
    const entry = detail();
    if (value === "content" && entry) onToolRead?.(entry);
  }}>
    <Modal id="tool-dialog" title={safe(detail()?.agentTask?.label ?? detail()?.tool?.toolName ?? "Task details")}
      titleId="tool-dialog-title" closeId="tool-dialog-close" closeLabel="Close task details" initialFocus="tool-dialog-close"
      class="tool-detail-dialog"
      toolCallId={detail()?.tool?.toolCallId} agentId={detail()?.agentTask?.id}
      header={<Tabs.List class="tool-tab-list" aria-label="Tool call sections">
        <Tabs.Trigger class="button" value="details">Details</Tabs.Trigger>
        <Tabs.Trigger class="button" value="content" disabled={!detail()?.tool}>Arguments &amp; Output</Tabs.Trigger>
      </Tabs.List>}>
      <div id="tool-dialog-find" class="tool-dialog-find" hidden={!searchField()}>
        <input ref={findInput} id="tool-find-input" class="tool-find-input" type="search" maxLength="256" autocomplete="off" spellcheck={false}
          value={query()} placeholder={`Find in ${searchField()}`} aria-label={`Find in ${searchField()}`}
          onInput={event => { setQuery(event.currentTarget.value); setMatchIndex(0); revealMatch(); }}
          onKeyDown={event => { if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); if (!event.repeat) moveMatch(event.shiftKey ? -1 : 1); } }} />
        <span id="tool-find-count" class="tool-find-count" role="status" hidden={!query() || !searchField() || searchedValue() === undefined}>{matches().length ? `${Math.min(matchIndex() + 1, matches().length)} / ${matches().length}` : "No matches"}</span>
        <Button id="tool-find-previous" class="button icon-button tool-find-nav" aria-label={`Previous match in ${searchField()}`} disabled={!matches().length} onClick={() => moveMatch(-1)}>↑</Button>
        <Button id="tool-find-next" class="button icon-button tool-find-nav" aria-label={`Next match in ${searchField()}`} disabled={!matches().length} onClick={() => moveMatch(1)}>↓</Button>
        <Button id="tool-find-close" class="button icon-button" aria-label="Close tool search" onClick={closeFind}><Icon name="close" /></Button>
      </div>
      <div id="tool-dialog-body" class="tool-dialog-content">
        <Show when={detail()}>
          <Tabs.Content value="details" class="tool-tab-panel">
          <Show when={detail()?.tool}><ToolOverview /></Show>
          <section class="agent-details"><For each={agentProfiles()}>{agent => <AgentDetails agent={agent} />}</For></section>
          <Show when={!detail()?.tool && detail()?.agentTask?.toolCallId}><p class="field-help agent-invocation-note">The launch call could not be matched unambiguously in this view. Recorded subagent metadata is shown above.</p></Show>
          </Tabs.Content>
          <Tabs.Content value="content" class="tool-tab-panel">
          <Show when={detail()?.tool}>{tool => <div class="tool-body">
            <p class="field-help tool-reading-note" role="status" hidden={!searchField() || searchedValue() !== undefined}>{tool().detailLoading ? `Loading recorded ${searchField()}…` : `No recorded ${searchField()} is available.`}</p>
            <div class="tool-fields"><For each={toolFields.filter(field => tool()[field] !== undefined)}>{field => <Field field={field} title={field[0].toUpperCase() + field.slice(1)} />}</For></div>
            <p class="tool-capture-note" hidden={!toolWarnings()}>{toolWarnings()}</p>
            <Show when={(tool().detailError || tool().detailsCaptured === false) && onToolRead}><Button class="button text-button compact tool-detail-retry" onClick={() => { const entry = detail(); if (entry) onToolRead?.(entry, true); }}>Retry details</Button></Show>
          </div>}</Show>
          </Tabs.Content>
        </Show>
      </div>
    </Modal>
  </Tabs>, host);
  onDialogClose("tool-dialog", () => {
    const key = detailOriginKey;
    const target = key ? document.querySelector<HTMLElement>(`[data-entry-key="${CSS.escape(key)}"] [data-detail-trigger]`) : null;
    setDetail(null); setSearchField(null); setQuery(""); setMatchIndex(0);
    detailOriginKey = null;
    onToolClose?.();
    if (restoreToolFocus) {
      if (target?.getClientRects().length) target.focus({ preventScroll: true });
      else if (detailOpener?.isConnected) detailOpener.focus({ preventScroll: true });
      else document.getElementById("events")?.focus({ preventScroll: true });
    }
    detailOpener = null;
  });
  function updateToolDialog(entry: TimelineItem) {
    const current = detail();
    if (!current || current.key !== entry.key || current.revision === entry.revision) return;
    setDetail(entry);
  }
  function closeToolDialog(restoreFocus = true) {
    restoreToolFocus = restoreFocus;
    closeDialog("tool-dialog");
  }
  function anchorElement(_item: TimelineItem, element: HTMLElement | null) { return element?.querySelector<HTMLElement>(":scope > .event-content, :scope > .markdown, :scope > .automatic-input, :scope > .message-media-content"); }
  return { node, safe, copy, copyFormula, formulaFor, event, marker, createInputView, messageFor, messageTarget, disposeEvent, anchorElement, toolWidth, clearToolMeasurements, clearAvatars: () => avatars.clear(), updateToolDialog, closeToolDialog, selectedTool: detail, toolDataVisible, setRunningEntry, isRunningEntry };
}
