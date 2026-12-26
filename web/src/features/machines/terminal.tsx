import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { SearchInput } from "../../components/search-input.tsx";
import { view } from "../../app/state.ts";
import { createCopyFeedback } from "../../shared/copy-feedback.ts";
import { cleanText } from "../../domain/model.ts";
import { TerminalConnection } from "./terminal-connection.ts";
import { TerminalSurfaceBridge } from "./terminal-surface-bridge.ts";
import { machineError, type MachineActions, type MachineSettings, type MachineTab } from "./types.ts";

export function MachineTerminal(props: { tab: MachineTab; active: boolean; online: boolean; settings: MachineSettings; actions: MachineActions; existing?: boolean; preview?: (href: string) => void }) {
  let frame!: HTMLIFrameElement, searchInput: HTMLInputElement | undefined;
  let surface: TerminalSurfaceBridge | undefined, connection: TerminalConnection | undefined;
  let disposed = false, opening = false, opened = Boolean(props.existing), surfaceReady = false;
  let size = { cols: 80, rows: 24 };
  const controller = new AbortController();
  const [status, setStatus] = createSignal<"connecting" | "connected" | "paused" | "exited" | "error">("connecting");
  const [message, setMessage] = createSignal("");
  const clipboard = createCopyFeedback();
  const [visible, setVisible] = createSignal(!document.hidden);
  const [findOpen, setFindOpen] = createSignal(false);
  const [findText, setFindText] = createSignal("");
  const [matches, setMatches] = createSignal("0 / 0");
  const active = () => props.active && props.online && visible();
  const focus = () => { if (active()) { frame.focus({ preventScroll: true }); surface?.send({ type: "focus" }); } };
  function find(previous = false, incremental = false) {
    surface?.send({ type: "find", query: findText(), previous, incremental });
    if (!findText()) setMatches("0 / 0");
  }
  function updateFind(text: string) {
    if (text === findText()) return;
    setFindText(text);
    find(false, true);
  }
  function openFind() {
    setFindOpen(true);
    queueMicrotask(() => { searchInput?.focus(); searchInput?.select(); find(false, true); });
  }
  function closeFind() { setFindOpen(false); surface?.send({ type: "clear-find" }); focus(); }
  function connect() {
    if (connection || !surfaceReady || !active() || disposed) return;
    connection = new TerminalConnection({
      machineId: props.tab.machineId, terminalId: props.tab.id, dimensions: () => size,
      reset: (cols, rows) => surface?.send({ type: "reset", cols, rows }),
      write: data => surface?.write(data) ?? Promise.resolve(),
      state: (state, text = "") => {
        if (disposed) return;
        setStatus(state); setMessage(text);
        if (state === "connected" && active()) {
          surface?.send({ type: "fit" });
          if (document.activeElement === document.body || document.activeElement === frame) focus();
        }
      },
    });
    focus(); connection.setActive(true);
  }
  async function open() {
    if (!surfaceReady || opening || !active() || disposed) return;
    if (opened) { connect(); return; }
    if (status() === "error") return;
    opening = true;
    try {
      await props.actions.machineRequest(props.tab.machineId, { operation: "terminal-open", id: props.tab.id, cwd: props.tab.path, ...size }, controller.signal);
      if (disposed) return;
      opened = true; connect();
    } catch (failure) {
      if (!disposed) { setStatus("error"); setMessage(`${machineError(failure)} Close this tab before opening another terminal.`); }
    } finally { opening = false; }
  }
  onMount(() => {
    surface = new TerminalSurfaceBridge(frame, {
      fontSize: () => props.settings.fontSize,
      preferWebgl: () => !view.compact && !/Windows/.test(navigator.userAgent),
      ready: (cols, rows) => { size = { cols, rows }; surfaceReady = true; void open(); },
      resize: (cols, rows) => { size = { cols, rows }; connection?.resize(); },
      active: value => { connection?.setActive(value); if (value) void open(); },
      input: (data, binary) => connection?.input(data, binary),
      results: (index, count) => setMatches(`${index < 0 ? 0 : index + 1} / ${count}`),
      selection: () => {},
      copy: text => void clipboard.copy(cleanText(text)),
      preview: props.preview,
      find: openFind,
      error: text => { setStatus("error"); setMessage(text); },
      resetting: () => {
        surfaceReady = false;
        connection?.dispose(); connection = undefined;
      },
    });
    surface.setActive(active());
  });
  createEffect(() => {
    const fontSize = props.settings.fontSize, enabled = active();
    surface?.send({ type: "font", fontSize });
    surface?.setActive(enabled);
  });
  const visibility = () => setVisible(!document.hidden);
  document.addEventListener("visibilitychange", visibility);
  onCleanup(() => {
    disposed = true; controller.abort();
    document.removeEventListener("visibilitychange", visibility);
    connection?.dispose(); surface?.dispose();
  });
  return <section class="machine-terminal" aria-label="Independent terminal" data-terminal-ready={status() === "connected"} data-compact={view.compact}>
    <Show when={findOpen()}><div class="terminal-find" role="search" aria-label="Terminal search">
      <SearchInput ref={searchInput} aria-label="Find terminal text" value={findText()} placeholder="Find" maxlength="256"
        onInput={event => { if (!event.isComposing) updateFind(event.currentTarget.value); }}
        onCompositionEnd={event => updateFind(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeFind(); }
          else if (event.key === "Enter") { event.preventDefault(); find(event.shiftKey); }
        }} />
      <span class="terminal-find-count" role="status">{matches()}</span>
      <Button class="button icon-button" aria-label="Previous terminal match" onClick={() => find(true)}><Icon name="back" /></Button>
      <Button class="button icon-button terminal-find-next" aria-label="Next terminal match" onClick={() => find()}><Icon name="back" /></Button>
      <Button class="button icon-button" aria-label="Close terminal search" onClick={closeFind}><Icon name="close" /></Button>
    </div></Show>
    <Show when={clipboard.state() === "failed"}><div class="terminal-notice" role="alert">Copy failed</div></Show>
    <Show when={message()}><div class="terminal-notice" role={status() === "error" ? "alert" : "status"}>{message()}
      <Show when={status() === "error" && connection && props.online}><Button class="button text-button" onClick={() => connection?.retry()}>Reconnect terminal</Button></Show>
    </div></Show>
    <Show when={!props.online}><p class="terminal-notice" role="status">Machine is offline. Terminal input is paused.</p></Show>
    <iframe ref={frame} class="terminal-frame" title="Terminal display" src="/terminal-surface" sandbox="allow-scripts allow-same-origin" />
  </section>;
}
