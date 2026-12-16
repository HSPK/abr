import { For, Show, createEffect, createMemo, createRoot, createSignal, createSelector, on, untrack, type Accessor, type JSX, type Setter } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import { insert, render as mount } from "solid-js/web";
import { secureMarkdownLinks } from "../../shared/markdown-fragment.ts";
import { cleanText as safe, eventCategory, messageText, messageSpeaker, lifecycleEvent, findLiteralMatches, toolFieldFilename, messageReadState } from "../../domain/model.ts";
import type { AgentRecord, Session, TimelineItem, TurnProgress, UserMessageItem } from "../../domain/model.ts";
import { BoundedCache } from "./state.ts";
import { automaticInput, type AutomaticInput } from "./automatic-input.ts";
import "./automatic-input.css";
import { ImageMessage } from "./message-images.tsx";
import type { ReadMessageImage } from "./message-image-cache.ts";
import { messageImages } from "../../../../extensions/copilot/message-images.mjs";
import { Button, Icon, Modal } from "../../components/index.ts";
import { CompactNotice } from "../../components/compact-notice.tsx";
import { openDialog, closeDialog, dialogOpen, onDialogClose } from "../../app/state.ts";
import type { UIElements } from "../../shared/dom.ts";
import { RunningRow } from "./running-mark.tsx";
import { ActivityMarker, toolIcon } from "./activity-row.tsx";
import { replyUsage, toolActivityLabel } from "../../domain/tool-groups.ts";
import { SubagentRow } from "./subagent-row.tsx";
import { Tabs } from "@kobalte/core/tabs";
import { formatDuration, formatTimestamp } from "../../shared/format.ts";
import { copyText } from "../../shared/clipboard.ts";
import { renderCitations } from "./citations.ts";
import { MessageAvatar } from "./message-avatar.tsx";
import { plainMathParts, type Formula, type FormulaFormat } from "./math-syntax.ts";
import { MarkdownCache, retainPreviewBlocks } from "./markdown-cache.ts";
import { FormulaCache } from "./math-cache.ts";
import { MathFormula, formulaFor, exportFormula } from "./math.tsx";
import type { MessageControls } from "../messages/controller.ts";
import { InlineMessageEditor } from "../messages/panel.tsx";

export interface RendererOptions {
  idPrefix?: string;
  root?: HTMLElement;
  inlineDetailHost?: HTMLElement;
  localLink?: (sessionId: string, href: string) => (() => void) | null;
  readImage?: ReadMessageImage;
  running?: () => boolean;
  liveProgress?: () => (TurnProgress & { startedAt: string; reportedAt: string }) | undefined;
  onAgentOpen?: (entry: TimelineItem) => void;
  onToolOpen?: (entry: TimelineItem, force?: boolean) => void;
  onToolRead?: (entry: TimelineItem, force?: boolean) => void;
  onToolClose?: () => void;
  onMessageRetry?: (entry: TimelineItem) => void;
  onDismissUnconfirmed?: (commandId: string) => void;
}
export interface UserMessageMarker extends UserMessageItem { time: { label: string; dateTime?: string } }
export interface MarkerHandlers {
  jump: (sequence: number) => void;
  preview: (button: HTMLButtonElement, item: UserMessageMarker) => void;
  hide: () => void;
}
interface RowRoot<T> { update: Setter<T>; dispose: () => void; read: Accessor<T>; setActive?: Setter<boolean> }
type ToolField = "arguments" | "output" | "error";
const toolFields: ToolField[] = ["arguments", "output", "error"];
type SlashCommand = NonNullable<Session["capabilities"]["input"]>["slashCommands"][number];
type EntryProps = { entry: TimelineItem };
export type Renderer = ReturnType<typeof createRenderer>;

export function createRenderer(notify: (message: string) => void, { idPrefix, root, inlineDetailHost, onAgentOpen, onToolOpen, onToolRead, onToolClose, onMessageRetry, onDismissUnconfirmed, readImage, localLink, running = () => false, liveProgress }: RendererOptions = {}) {
  const domId = (id: string) => idPrefix ? `${idPrefix}-${id}` : id;
  const detailId = domId(inlineDetailHost ? "tool-detail" : "tool-dialog");
  const controlIcon = (name: string, fallback?: string) => inlineDetailHost ? <Icon name={name} /> : fallback;
  const roots = new WeakMap<HTMLElement, RowRoot<TimelineItem>>();
  const messageContents = new WeakMap<HTMLElement, { text: Accessor<string>; automatic: Accessor<AutomaticInput | undefined> }>();
  const markerRoots = new WeakMap<HTMLElement, RowRoot<UserMessageMarker>>();
  const markdownCache = new MarkdownCache();
  const formulaCache = new FormulaCache();
  const clearMarkdown = () => { markdownCache.clear(); formulaCache.clear(); };
  const expandedNotices = new BoundedCache<string, boolean>(128);
  const [runningEntry, setRunningEntry] = createSignal<string | null>(null);
  const [messageControls, setMessageControls] = createSignal<MessageControls>();
  const isRunningEntry = createSelector(() => running() ? runningEntry() : null);
  const senderTime = new Intl.DateTimeFormat(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const [detail, setDetail] = createSignal<TimelineItem | null>(null);
  const [searchField, setSearchField] = createSignal<ToolField | null>(null);
  const [detailTab, setDetailTab] = createSignal("details");
  const detailOpen = createMemo(() => inlineDetailHost ? detail() !== null : dialogOpen(detailId));
  const toolDataVisible = () => detailOpen() && detailTab() === "content";
  const [query, setQuery] = createSignal("");
  const [matchIndex, setMatchIndex] = createSignal(0);
  let detailOpener: HTMLElement | null = null;
  let detailOriginKey: string | null = null;
  let restoreToolFocus = true;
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
    catch { return; }
    await copy(value, `Formula copied as ${format === "latex" ? "LaTeX" : format === "markdown" ? "Markdown" : format === "mathml" ? "MathML" : "HTML"}`);
  }
  function plainMessage(text: string) {
    return plainMathParts(text).map(part => typeof part === "string" ? part : <MathFormula formula={part} cache={formulaCache} />);
  }
  function markdown(value: unknown, citations?: unknown, sessionId?: string) {
    const text = safe(value);
    const { fragment, tables: tableSources, formulas: mathSources } = markdownCache.read(text);
    for (const placeholder of fragment.querySelectorAll("[data-abr-math]")) {
      const formula = mathSources.get(placeholder.getAttribute("data-abr-math") ?? "");
      placeholder.removeAttribute("data-abr-math");
      if (formula) {
        const element = <MathFormula formula={formula} cache={formulaCache} />;
        if (element instanceof HTMLElement) placeholder.replaceWith(element);
      }
    }
    renderCitations(fragment, citations, text.length, safe);
    secureMarkdownLinks(fragment, href => sessionId ? localLink?.(sessionId, href) : undefined);
    for (const pre of fragment.querySelectorAll("pre")) {
      const wrapper = node("div", "code-block");
      pre.replaceWith(wrapper);
      const toolbar = <div class="code-toolbar"><span>Code</span><button type="button" class="copy-button" onClick={() => copy(pre.textContent, "Code copied")}>{controlIcon("copy")}Copy code</button></div>;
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
  function MessageLoading(props: EntryProps) {
    return <Show when={props.entry.messageLoading}>{message =>
      <span class="field-help message-load-note" data-state="loading" role="status" ref={textHint}>{message()}</span>
    }</Show>;
  }
  function Speaker(props: EntryProps) {
    const speaker = () => props.entry.speaker ?? messageSpeaker(props.entry);
    const time = () => {
      const date = new Date(props.entry.event.timestamp);
      return Number.isFinite(date.valueOf()) ? senderTime.format(date) : "Time unavailable";
    };
    return <><MessageAvatar speaker={speaker()} /><div class="event-header"><div class="sender-line">
      <h3 class="event-label">{safe(speaker().name)}</h3>
      <time dateTime={props.entry.event.timestamp}>{time()}</time>
      <MessageLoading entry={props.entry} />
      <Show when={props.entry.localStatus}><span class="local-message-status" role="status" data-command-id={props.entry.localCommandId}>{props.entry.localStatus}</span></Show>
      <Show when={props.entry.localDeliveryUnconfirmed}>
        <span
          class="local-message-error"
          role="status"
          data-state={props.entry.localDeliveryState ?? "confirming"}
          title={props.entry.localDeliveryState === "unconfirmed"
            ? (props.entry.localDeliveryError
              ? `${safe(props.entry.localDeliveryError)} Check native history before retrying.`
              : "Delivery was not confirmed. Check native history before retrying.")
            : "Delivery is not yet confirmed. Your message is kept here while its receipt is checked automatically. Do not send it again."}
          data-command-id={props.entry.localCommandId}
        >
          {props.entry.localDeliveryState === "unconfirmed" ? "Delivery unconfirmed" : "Confirming delivery"}
        </span>
        <Show when={props.entry.localDeliveryState === "unconfirmed" && props.entry.localCommandId && onDismissUnconfirmed}>
          <button
            type="button"
            class="local-message-dismiss"
            data-command-id={props.entry.localCommandId}
            aria-label="Dismiss unconfirmed message"
            onClick={() => onDismissUnconfirmed?.(props.entry.localCommandId!)}
          >
            Dismiss
          </button>
        </Show>
      </Show>
    </div><Show when={!props.entry.speakerHeader && props.entry.event.type === "user.message" && !props.entry.isUserMessage}><span class="agent-label">Agent input</span></Show></div></>;
  }
  function Notice(props: EntryProps & { input: AutomaticInput }) {
    return <CompactNotice kind={props.input.kind} label={props.input.label} title={props.input.preview} body={props.input.body}
      open={expandedNotices.peek(props.entry.key) === true} onToggle={open => expandedNotices.set(props.entry.key, open)}>
      <Show when={props.input.kind === "notification" && !props.entry.isUserMessage}><div class="sender-line">
        <time dateTime={props.entry.event.timestamp}>{new Date(props.entry.event.timestamp).toLocaleTimeString()}</time><MessageLoading entry={props.entry} />
      </div></Show>
    </CompactNotice>;
  }
  function AssistantProgress(props: EntryProps & { active: Accessor<boolean> }) {
    return <Show when={props.entry.runProgress}>{run =>
      <Show when={run().subagent || isRunningEntry(run().ownerKey)}>
        <RunningRow active={props.active} startedAt={run().startedAt} ownerKey={run().ownerKey}
          progress={replyUsage(run(), run().subagent ? undefined : liveProgress?.())} />
      </Show>
    }</Show>;
  }
  function Message(props: EntryProps) {
    const assistant = createMemo(() => props.entry.event.type === "assistant.message");
    const citations = createMemo(() => props.entry.event.data.citations);
    const sessionId = createMemo(() => props.entry.event.sessionId);
    const content = createMemo(() => safe(props.entry.messageText ?? messageText(props.entry.event.data)));
    let preview: ChildNode[] | undefined;
    const rendered = createMemo(() => {
      if (!assistant()) return plainMessage(content());
      const blocks = markdown(content(), citations(), sessionId());
      if (preview) retainPreviewBlocks(preview, blocks);
      preview = untrack(() => props.entry.event.data.contentTruncated && !props.entry.messageDetailLoaded) ? blocks : undefined;
      return blocks;
    });
    const automatic = createMemo(() => props.entry.isUserMessage && !props.entry.localCommandId ? automaticInput(content()) : undefined);
    const showHeader = () => !assistant() || props.entry.showAssistantHeader !== false;
    const context = () => props.entry.ownerAgent?.description ?? props.entry.event.data.agentDescription;
    const readState = () => messageReadState(props.entry, content().length);
    return <article class={`event ${assistant() ? "assistant" : props.entry.isUserMessage ? "user" : "agent-message"}${showHeader() ? "" : " continuation"}${props.entry.activeAnchor ? " user-anchor-active" : ""}`}
      ref={element => messageContents.set(element, { text: content, automatic })}
      data-sequence={props.entry.sequence} data-entry-key={props.entry.key}
      data-speaker={assistant() ? props.entry.event.data.agentId ? "subagent" : "copilot" : props.entry.isUserMessage ? "user" : "agent"}
      data-user-message={props.entry.isUserMessage ? "true" : undefined}>
      <Show when={showHeader()}><Speaker entry={props.entry} /></Show>
      <Show when={context() && !props.entry.ownerAgent?.toolCallId && showHeader()}><p class="subagent-context">{safe(context())}</p></Show>
      <Show when={messageControls()?.editing(props.entry.event)} fallback={<Show when={automatic()} fallback={<Show when={assistant()} fallback={
        <Show when={readImage && messageImages(props.entry.event.data).length} fallback={<pre class="event-content">{rendered()}</pre>}>
          <ImageMessage entry={props.entry} text={props.entry.event.data.content === "" ? "" : content()} renderText={plainMessage} read={readImage!} compact={Boolean(inlineDetailHost)} />
        </Show>}><div class="markdown">{rendered()}</div></Show>}>
        {input => <Notice entry={props.entry} input={input()} />}
      </Show>}><InlineMessageEditor controller={messageControls()!} /></Show>
      <Show when={readState()?.state !== "loading" && readState()}>{state => <><p class="field-help message-load-note" data-state={state().state}>{state().message}</p>
        <Show when={state().retry && onMessageRetry}><button type="button" class="button text-button compact message-detail-retry" onClick={() => onMessageRetry?.(props.entry)}>{controlIcon("refresh")}Retry message</button></Show></>}</Show>
    </article>;
  }
  function openToolDialog(item: TimelineItem, opener?: HTMLElement | null, originKey = item.key) {
    detailOpener = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    restoreToolFocus = true;
    detailOriginKey = originKey;
    setSearchField(null); setDetailTab("details"); setQuery(""); setMatchIndex(0);
    setDetail(item);
    if (!inlineDetailHost) openDialog(detailId);
    toolDialog = document.getElementById(detailId);
    document.getElementById(domId("tool-dialog-close"))?.focus({ preventScroll: Boolean(inlineDetailHost) });
    onToolOpen?.(item);
  }
  function Task(props: EntryProps) {
    const name = () => props.entry.tool?.toolName;
    const label = () => safe(toolActivityLabel(props.entry.tool?.toolDescription, name()));
    const status = () => props.entry.tool?.status;
    return <div class="activity-entry tool-call" data-sequence={props.entry.sequence} data-entry-key={props.entry.key}
      data-tool-call-id={props.entry.tool?.toolCallId}
      data-tool-status={props.entry.tool?.status} data-tool-color="neutral">
      <button class="activity-row activity-action tool-badge" classList={{ "tool-group-member": props.entry.toolGroupMember }}
        type="button" aria-haspopup={inlineDetailHost ? undefined : "dialog"} aria-controls={detailId} data-detail-trigger="true"
        aria-label={[label(), ...(label() === name() ? [] : [safe(name())]), safe(status()), safe(props.entry.ownerAgent?.label)].filter(Boolean).join(", ")}
        aria-expanded={detailOpen() && detailOriginKey === props.entry.key}
        onClick={event => openToolDialog(props.entry, event.currentTarget, props.entry.key)}>
        <ActivityMarker icon={toolIcon(name())} /><span class="tool-caption"><span class="tool-name">{label()}</span>
          <Show when={status() === "Failed"}><span class="tool-failure">Failed</span></Show>
        </span>
      </button>
    </div>;
  }
  function ToolGroup(props: EntryProps & { toggle?: (key: string) => void }) {
    const group = () => props.entry.toolGroup!;
    return <div class="activity-entry tool-call-group" data-sequence={props.entry.sequence} data-entry-key={props.entry.key}
      data-phase={group().running ? "running" : "finished"}>
      <button class="activity-row activity-action tool-toggle" type="button" aria-expanded={group().expanded}
        aria-label={`${safe(group().label)}, ${group().count} tool calls${group().failed ? `, ${group().failed} failed` : ""}`}
        onClick={() => props.toggle?.(props.entry.key)}>
        <ActivityMarker icon={group().expanded ? "chevron" : "forward"} />
        <span class="tool-caption"><span class="tool-name">{safe(group().label)}</span>
          <Show when={group().failed}><span class="tool-failure">{group().failed} failed</span></Show>
        </span>
      </button>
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
      <Notice entry={props.entry} input={{ kind: "notification", label: "Notification",
        preview: permission() ? "Needs local handling" : info()?.label ?? data().type, body: description() }} />
    </article>;
  }
  function event(entry: TimelineItem, existing?: HTMLElement | null, toggleGroup?: (key: string) => void): HTMLElement {
    const previous = existing && roots.get(existing);
    if (previous) { previous.update(() => entry); return existing; }
    return createRoot(dispose => {
      const [item, update] = createSignal(entry);
      const [active, setActive] = createSignal(true);
      const element = entry.speakerHeader
          ? <article class="speaker-row" data-entry-key={item().key} data-sequence={item().sequence} data-agent-id={item().speaker?.agentId}
              data-speaker={item().speaker?.agentId ? "subagent" : "copilot"}>
              <Speaker entry={item()} />
              <Show when={item().waitingForReply}><span class="reply-waiting">Waiting for reply…</span></Show>
            </article>
          : entry.agentTask
            ? <SubagentRow active={active} entry={item()} inlineDetailId={inlineDetailHost ? detailId : undefined}
                expanded={inlineDetailHost ? detailOpen() && detailOriginKey === item().key : undefined} onOpen={event => {
                const current = item();
                const enriched = current.agentTask && current.launchTool
                  ? { ...current.launchTool, agentTask: current.agentTask, launchTool: current.launchTool, revision: `${current.launchTool.revision}:task-${current.agentTask.version}` }
                  : current;
                if (onAgentOpen) onAgentOpen(enriched);
                else openToolDialog(enriched, event.currentTarget, current.key);
              }} />
            : entry.toolGroup ? <ToolGroup entry={item()} toggle={toggleGroup} /> : entry.tool
              ? <Task entry={item()} />
              : eventCategory(entry.event) === "activity"
                ? <Activity entry={item()} />
                : <Message entry={item()} />;
      if (!(element instanceof HTMLElement)) { dispose(); throw new Error("Timeline row did not render an HTML element"); }
      // The active assistant owns one footer, after the last visible body, tool or disclosure.
      insert(element, <AssistantProgress entry={item()} active={active} />, null);
      roots.set(element, { update, dispose, read: item, setActive });
      return element;
    });
  }
  function setEventActive(element: HTMLElement | null, active: boolean) {
    if (element) roots.get(element)?.setActive?.(active);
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
    return messageContents.get(element)?.text() ?? null;
  }
  function messageTarget(element: HTMLElement) {
    const entry = roots.get(element)?.read();
    if (!entry?.isUserMessage || entry.localCommandId || entry.event.type !== "user.message" ||
        entry.event.data.agentId || entry.event.data.parentToolCallId) return undefined;
    const text = messageFor(element) ?? "";
    if (messageContents.get(element)?.automatic()) return undefined;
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
    if (!findMark?.isConnected || !findMark.parentElement) return;
    const pre = findMark.parentElement;
    const bounds = findMark.getBoundingClientRect(), field = pre.getBoundingClientRect();
    const scale = inlineDetailHost && pre.offsetHeight ? field.height / pre.offsetHeight || 1 : 1;
    pre.scrollTop += (bounds.top - field.top + bounds.height / 2) / scale - pre.clientHeight / 2;
    const body = document.getElementById(domId("tool-dialog-body"));
    if (body) {
      const visible = body.getBoundingClientRect(), selected = findMark.getBoundingClientRect();
      if (selected.top < visible.top || selected.bottom > visible.bottom) body.scrollTop += (selected.top - visible.top - (visible.height - selected.height) / 2) / scale;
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
        }}>{controlIcon("search", "Find")}</Button>
        <Button class="button text-button compact tool-field-save" aria-label={`Save ${props.field} as text`} onClick={save}>{controlIcon("arrow-down", "Save")}</Button>
        <Button class="button text-button compact tool-field-copy" aria-label={`Copy ${props.field}`} onClick={copyField}>{controlIcon("copy", "Copy")}</Button>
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
  function DetailTabs() {
    return <Tabs.List class="tool-tab-list" aria-label="Tool call sections">
      <Tabs.Trigger class="button" value="details">{controlIcon("info")}Details</Tabs.Trigger>
      <Tabs.Trigger class="button" value="content" disabled={!detail()?.tool}>{controlIcon("code")}Arguments &amp; Output</Tabs.Trigger>
    </Tabs.List>;
  }
  function DetailSurface(props: { children: JSX.Element }) {
    const title = () => safe(detail()?.agentTask?.label ?? detail()?.tool?.toolName ?? "Task details");
    const titleId = domId("tool-dialog-title"), closeId = domId("tool-dialog-close");
    if (!inlineDetailHost) return <Modal id={detailId} title={title()} titleId={titleId} closeId={closeId}
      closeLabel="Close task details" initialFocus={closeId} class="tool-detail-dialog"
      toolCallId={detail()?.tool?.toolCallId} agentId={detail()?.agentTask?.id} header={<DetailTabs />}>
      {props.children}
    </Modal>;
    return <Show when={detail() !== null}>
      <section id={detailId} class="panel-tool-detail" aria-labelledby={titleId}
        data-tool-call-id={detail()?.tool?.toolCallId} data-agent-id={detail()?.agentTask?.id}
        on:keydown={event => {
          if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
          event.preventDefault(); event.stopPropagation();
          if (!event.repeat) { if (searchField()) closeFind(); else closeToolDialog(); }
        }}>
        <header class="panel-detail-heading">
          <h3 id={titleId}>{title()}</h3>
          <Button id={closeId} class="button icon-button" aria-label="Close task details" onClick={() => closeToolDialog()}><Icon name="close" /></Button>
        </header>
        <DetailTabs />
        {props.children}
      </section>
    </Show>;
  }
  const host = inlineDetailHost ?? document.createElement("div");
  if (!inlineDetailHost) document.body.append(host);
  const disposeDialog = mount(() => <Tabs class="tool-tabs" value={detailTab()} onChange={value => {
    setDetailTab(value); setSearchField(null); setQuery(""); setMatchIndex(0);
    const entry = detail();
    if (value === "content" && entry) onToolRead?.(entry);
  }}>
    <DetailSurface>
      <div id={domId("tool-dialog-find")} class="tool-dialog-find" hidden={!searchField()}>
        <input ref={findInput} id={domId("tool-find-input")} class="tool-find-input" type="search" maxLength="256" autocomplete="off" spellcheck={false}
          value={query()} placeholder={`Find in ${searchField()}`} aria-label={`Find in ${searchField()}`}
          onInput={event => { setQuery(event.currentTarget.value); setMatchIndex(0); revealMatch(); }}
          onKeyDown={event => { if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); if (!event.repeat) moveMatch(event.shiftKey ? -1 : 1); } }} />
        <span id={domId("tool-find-count")} class="tool-find-count" role="status" hidden={!query() || !searchField() || searchedValue() === undefined}>{matches().length ? `${Math.min(matchIndex() + 1, matches().length)} / ${matches().length}` : "No matches"}</span>
        <Button id={domId("tool-find-previous")} class="button icon-button tool-find-nav tool-find-previous" aria-label={`Previous match in ${searchField()}`} disabled={!matches().length} onClick={() => moveMatch(-1)}>{controlIcon("arrow-up", "↑")}</Button>
        <Button id={domId("tool-find-next")} class="button icon-button tool-find-nav tool-find-next" aria-label={`Next match in ${searchField()}`} disabled={!matches().length} onClick={() => moveMatch(1)}>{controlIcon("arrow-down", "↓")}</Button>
        <Button id={domId("tool-find-close")} class="button icon-button tool-find-close" aria-label="Close tool search" onClick={closeFind}><Icon name="close" /></Button>
      </div>
      <div id={domId("tool-dialog-body")} class="tool-dialog-content">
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
            <Show when={(tool().detailError || tool().detailsCaptured === false) && onToolRead}><Button class="button text-button compact tool-detail-retry" onClick={() => { const entry = detail(); if (entry) onToolRead?.(entry, true); }}>{controlIcon("refresh")}Retry details</Button></Show>
          </div>}</Show>
          </Tabs.Content>
        </Show>
      </div>
    </DetailSurface>
  </Tabs>, host);
  function finishClose() {
    const key = detailOriginKey;
    const target = key ? (root ?? document).querySelector<HTMLElement>(`[data-entry-key="${CSS.escape(key)}"] [data-detail-trigger]`) : null;
    setDetail(null); setSearchField(null); setQuery(""); setMatchIndex(0);
    detailOriginKey = null;
    onToolClose?.();
    if (restoreToolFocus) {
      if (detailOpener?.isConnected && detailOpener.getClientRects().length) detailOpener.focus({ preventScroll: true });
      else if (target?.getClientRects().length) target.focus({ preventScroll: true });
      else (root ? root.querySelector<HTMLElement>(".events") : document.getElementById("events"))?.focus({ preventScroll: true });
    }
    detailOpener = null;
    toolDialog = null;
  }
  const removeCloseHandler = inlineDetailHost ? undefined : onDialogClose(detailId, finishClose);
  function updateToolDialog(entry: TimelineItem) {
    const current = detail();
    if (!current || current.key !== entry.key || current.revision === entry.revision) return;
    setDetail(entry);
  }
  function closeToolDialog(restoreFocus = true) {
    restoreToolFocus = restoreFocus;
    if (!inlineDetailHost) closeDialog(detailId);
    else if (detail()) finishClose();
  }
  function anchorElement(_item: TimelineItem, element: HTMLElement | null) { return element?.querySelector<HTMLElement>(":scope > .event-content, :scope > .markdown, :scope > .automatic-input, :scope > .message-media-content"); }
  function dispose() { closeToolDialog(false); removeCloseHandler?.(); disposeDialog(); if (!inlineDetailHost) host.remove(); clearMarkdown(); }
  return { dispose, node, safe, copy, copyFormula, formulaFor, event, setEventActive, marker, createInputView, messageFor, messageTarget, disposeEvent, anchorElement, clearMarkdown, openToolDialog, updateToolDialog, closeToolDialog, selectedTool: detail, toolDataVisible, isRunning: () => running(), setRunningEntry, isRunningEntry, setMessageControls };
}
