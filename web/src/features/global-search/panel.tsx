import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { Button, EmptyState, Icon, LoadingPlaceholder, Modal } from "../../components/index.ts";
import { closeDialog, openDialog, view } from "../../app/state.ts";
import type { ApplicationActions, GlobalSessionResult } from "../../app/contracts.ts";
import type { NavigationEntry } from "../../../../src/protocol/navigation-protocol.ts";
import { sessionIndicator } from "../../domain/model.ts";
import "./panel.css";

type Scope = "sessions" | "messages" | "commands";
type Result = { key: string; title: string; subtitle?: string; indicator?: ReturnType<typeof sessionIndicator>; run(): void };

export function GlobalSearch(props: { actions: () => ApplicationActions }) {
  const [scope, setScope] = createSignal<Scope>("sessions");
  const [query, setQuery] = createSignal("");
  const [messages, setMessages] = createSignal<NavigationEntry[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [active, setActive] = createSignal(0);
  let list: HTMLDivElement | undefined;
  let version = 0;
  const sessions = createMemo(() => {
    view.registry.total; view.target.generation; if (!view.signedIn) return [];
    return props.actions().globalSessions(query());
  });
  const commands = createMemo(() => {
    view.target.generation; view.controls.ready; if (!view.signedIn) return [];
    return props.actions().globalCommands(query());
  });
  const results = createMemo<Result[]>(() => scope() === "sessions"
    ? sessions().map(sessionResult)
    : scope() === "messages"
      ? messages().map(message => ({
        key: `message:${message.id}`, title: message.preview, subtitle: new Date(message.timestamp).toLocaleString(),
        run: () => props.actions().openGlobalMessage(message.sequence),
      }))
      : commands().map(command => ({
        key: `command:${command.name}`, title: command.usage, subtitle: command.description,
        run: () => props.actions().useGlobalCommand(command.usage),
      })));
  function sessionResult(session: GlobalSessionResult): Result {
    return {
      key: `session:${session.id}`, title: session.title, subtitle: `${session.project} · ${session.machine}`,
      indicator: sessionIndicator(session), run: () => { closeDialog("global-search-dialog"); props.actions().selectSession(session.id); },
    };
  }
  function chooseScope(next: Scope, focusInput = true) {
    setScope(next); setActive(0); setError("");
    queueMicrotask(() => document.getElementById(focusInput ? "global-search-input" : `global-search-tab-${next}`)?.focus({ preventScroll: true }));
  }
  createEffect(() => {
    const open = view.dialogs["global-search-dialog"] === true;
    if (!open) return;
    setScope("sessions"); setQuery(""); setMessages([]); setError(""); setActive(0);
  });
  createEffect(() => {
    const search = query().trim(), selected = scope(), open = view.dialogs["global-search-dialog"] === true;
    const requestVersion = ++version;
    if (!open || selected !== "messages" || !search) { setMessages([]); setLoading(false); return; }
    setLoading(true); setError("");
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void props.actions().globalMessages(search, controller.signal).then(result => {
        if (requestVersion === version) setMessages(result);
      }).catch(failure => {
        if (requestVersion === version && !controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Message search failed");
      }).finally(() => { if (requestVersion === version) setLoading(false); });
    }, 180);
    onCleanup(() => { clearTimeout(timer); controller.abort(); });
  });
  createEffect(() => { query(); scope(); setActive(0); });
  createEffect(() => {
    const index = active(), count = results().length;
    if (index >= count) setActive(0);
  });
  onMount(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      if (!view.signedIn) return;
      if (view.dialogs["global-search-dialog"]) { closeDialog("global-search-dialog"); return; }
      openDialog("global-search-dialog");
      queueMicrotask(() => document.getElementById("global-search-input")?.focus({ preventScroll: true }));
    };
    window.addEventListener("keydown", shortcut);
    onCleanup(() => window.removeEventListener("keydown", shortcut));
  });
  function keyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const count = results().length;
      if (count) {
        const index = (active() + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
        setActive(index);
        list?.children[index]?.scrollIntoView({ block: "nearest", behavior: "instant" });
      }
    } else if (event.key === "Enter") {
      const result = results()[active()];
      if (result) { event.preventDefault(); result.run(); }
    }
  }
  return <Modal id="global-search-dialog" class="global-search-dialog" title="Search and commands"
    initialFocus="global-search-input" closeLabel="Close search">
    <div class="global-search-input-row">
      <Icon name="search" />
      <input id="global-search-input" class="global-search-input" type="search" autocomplete="off" spellcheck={false} maxLength={256}
        role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="global-search-results"
        aria-activedescendant={results().length ? `global-search-result-${active()}` : undefined}
        aria-label="Search sessions, messages, and commands" placeholder={scope() === "sessions" ? "Search sessions…" : scope() === "messages" ? "Search messages…" : "Search commands…"}
        value={query()} onInput={event => setQuery(event.currentTarget.value)} onKeyDown={keyDown} />
    </div>
    <div class="global-search-scopes" role="tablist" aria-label="Search scope">
      <For each={["sessions", "messages", "commands"] as const}>{item =>
        <Button id={`global-search-tab-${item}`} class="button" role="tab" aria-selected={scope() === item}
          aria-controls="global-search-body" tabIndex={scope() === item ? 0 : -1}
          onKeyDown={event => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const scopes: Scope[] = ["sessions", "messages", "commands"];
            const index = event.key === "Home" ? 0 : event.key === "End" ? 2
              : (scopes.indexOf(item) + (event.key === "ArrowRight" ? 1 : 2)) % scopes.length;
            chooseScope(scopes[index]!, false);
          }} onClick={() => chooseScope(item)}>
          {item[0]!.toUpperCase() + item.slice(1)}
        </Button>}</For>
    </div>
    <div id="global-search-body" class="global-search-body" role="tabpanel" aria-labelledby={`global-search-tab-${scope()}`}>
      <div class="global-search-caption" aria-hidden="true">
        <span>{scope() === "sessions" ? query().trim() ? "Matching sessions" : "Recent sessions"
          : scope() === "messages" ? "Current conversation" : "Available commands"}</span>
        <span>{loading() ? "Searching…" : results().length ? `${results().length} results` : ""}</span>
      </div>
      <div ref={list} id="global-search-results" class="global-search-results" role="listbox"
        aria-label={`${scope()} results`} aria-busy={loading()}>
        <For each={results()}>{(result, index) =>
          <button id={`global-search-result-${index()}`} role="option" aria-selected={active() === index()}
            class="global-search-result" data-kind={scope()} tabIndex={-1}
            onPointerMove={event => { if (event.pointerType !== "touch") setActive(index()); }} onClick={result.run}>
            <span class="global-search-result-icon"><Icon name={scope() === "commands" ? "terminal" : "messages"} /></span>
            <span class="global-search-result-copy">
              <span class="global-search-result-title">{result.title}</span>
              <Show when={result.subtitle}><span class="global-search-result-subtitle">{result.subtitle}</span></Show>
            </span>
            <Show when={result.indicator}>{indicator =>
              <span class="session-indicator" role="img" aria-label={indicator().label} title={indicator().label} data-state={indicator().state} />
            }</Show>
          </button>}</For>
      </div>
      <Show when={loading() && !error()}>
        <LoadingPlaceholder variant="overlay" class="global-search-loading" label="Searching messages" />
      </Show>
      <Show when={(!results().length && !loading()) || error()}>
        <EmptyState layout="overlay" class="global-search-empty" role={error() ? "alert" : "status"} icon="search"
          title={error() || (scope() === "messages" && !view.selected ? "Select a session to search its messages." : query().trim() ? "No results"
            : scope() === "messages" ? "Find a message" : scope() === "commands" ? "No commands available" : "No sessions available")}
          message={!error() ? (query().trim() ? "Try a different search."
            : scope() === "messages" ? "Search within the current conversation." : "Connect a session to get started.") : undefined} />
      </Show>
    </div>
    <div class="global-search-footer" aria-hidden="true">
      <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
      <span><kbd>↵</kbd> {scope() === "commands" ? "Use command" : "Open"}</span>
      <span class="global-search-dismiss"><kbd>Esc</kbd> Close</span>
    </div>
  </Modal>;
}
