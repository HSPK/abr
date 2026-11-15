import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { Button, Icon, Modal } from "../../components/index.tsx";
import { closeDialog, openDialog, view } from "../../app/state.ts";
import type { ApplicationActions, GlobalSessionResult } from "../../app/contracts.ts";
import type { NavigationEntry } from "../../../../src/navigation-protocol.ts";
import "./panel.css";

type Scope = "sessions" | "messages" | "commands";
type Result = { key: string; title: string; subtitle?: string; meta?: string; run(): void };

export function GlobalSearch(props: { actions: () => ApplicationActions }) {
  const [scope, setScope] = createSignal<Scope>("sessions");
  const [query, setQuery] = createSignal("");
  const [messages, setMessages] = createSignal<NavigationEntry[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [active, setActive] = createSignal(0);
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
        key: `message:${message.id}`, title: message.preview, meta: new Date(message.timestamp).toLocaleString(),
        run: () => props.actions().openGlobalMessage(message.sequence),
      }))
      : commands().map(command => ({
        key: `command:${command.name}`, title: command.usage,
        run: () => props.actions().useGlobalCommand(command.usage),
      })));
  function sessionResult(session: GlobalSessionResult): Result {
    return {
      key: `session:${session.id}`, title: session.title, subtitle: session.project,
      meta: session.status, run: () => { closeDialog("global-search-dialog"); props.actions().selectSession(session.id); },
    };
  }
  function chooseScope(next: Scope) {
    setScope(next); setActive(0); setError("");
    queueMicrotask(() => document.getElementById("global-search-input")?.focus({ preventScroll: true }));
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
  onMount(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      if (!view.signedIn) return;
      openDialog("global-search-dialog");
      queueMicrotask(() => document.getElementById("global-search-input")?.focus({ preventScroll: true }));
    };
    window.addEventListener("keydown", shortcut);
    onCleanup(() => window.removeEventListener("keydown", shortcut));
  });
  function keyDown(event: KeyboardEvent) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const count = results().length;
      if (count) setActive((active() + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
    } else if (event.key === "Enter") {
      const result = results()[active()];
      if (result) { event.preventDefault(); result.run(); }
    }
  }
  return <Modal id="global-search-dialog" class="global-search-dialog" title="Search and commands"
    initialFocus="global-search-input" closeLabel="Close search">
    <div class="global-search-input-row">
      <Icon name="search" />
      <input id="global-search-input" type="search" autocomplete="off" spellcheck={false} maxLength={256}
        aria-label="Search sessions, messages, and commands" placeholder={scope() === "sessions" ? "Search sessions…" : scope() === "messages" ? "Search current session messages…" : "Search commands…"}
        value={query()} onInput={event => setQuery(event.currentTarget.value)} onKeyDown={keyDown} />
      <kbd>{navigator.platform.includes("Mac") ? "⌘K" : "Ctrl K"}</kbd>
    </div>
    <div class="global-search-scopes" role="tablist" aria-label="Search scope">
      <For each={["sessions", "messages", "commands"] as const}>{item =>
        <Button class="button text-button" role="tab" aria-selected={scope() === item} onClick={() => chooseScope(item)}>
          {item[0]!.toUpperCase() + item.slice(1)}
        </Button>}</For>
    </div>
    <div class="global-search-results" role="listbox" aria-label={`${scope()} results`} aria-busy={loading()}>
      <For each={results()}>{(result, index) =>
        <button role="option" aria-selected={active() === index()} class="global-search-result"
          onPointerMove={() => setActive(index())} onClick={result.run}>
          <span><strong>{result.title}</strong><Show when={result.subtitle}><small>{result.subtitle}</small></Show></span>
          <Show when={result.meta}><em>{result.meta}</em></Show>
        </button>}</For>
      <Show when={loading()}><p class="empty-copy">Searching messages…</p></Show>
      <Show when={error()}><p class="file-pane-note" role="alert">{error()}</p></Show>
      <Show when={!loading() && !error() && !results().length && query().trim()}><p class="empty-copy">No results</p></Show>
    </div>
  </Modal>;
}
