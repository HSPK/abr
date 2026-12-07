import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { Button, EmptyState, Icon, LoadingPlaceholder, Modal } from "../../components/index.ts";
import { closeDialog, openDialog, view } from "../../app/state.ts";
import type { ApplicationActions, GlobalSessionResult } from "../../app/contracts.ts";
import type { NavigationEntry } from "../../../../src/protocol/navigation-protocol.ts";
import { sessionIndicator } from "../../domain/model.ts";
import { formatSearchTime } from "../settings/search-time-zone.ts";
import "./panel.css";

const scopes = ["sessions", "messages"] as const;
type Scope = typeof scopes[number];
type Result = { title: string; detail?: string; session?: GlobalSessionResult; run(): void };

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
    if (!view.signedIn || !view.dialogs["global-search-dialog"] || scope() !== "sessions") return [];
    view.inventoryRevision; view.target.generation;
    return props.actions().globalSessions(query());
  });
  const results = createMemo<Result[]>(() => scope() === "sessions"
    ? sessions().map(sessionResult)
    : messages().map(message => ({
      title: message.preview, detail: formatSearchTime(message.timestamp),
      run: () => props.actions().openGlobalMessage(message.sequence),
    })));
  function sessionResult(session: GlobalSessionResult): Result {
    return {
      title: session.title, detail: `${session.project} · ${session.machine}`,
      session, run: () => { closeDialog("global-search-dialog"); props.actions().selectSession(session.id); },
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
  return <Modal id="global-search-dialog" class="global-search-dialog" title="Search"
    initialFocus="global-search-input" closeLabel="Close search">
    <div class="global-search-input-row">
      <Icon name="search" />
      <input id="global-search-input" class="global-search-input" type="search" autocomplete="off" spellcheck={false} maxLength={256}
        role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="global-search-results"
        aria-activedescendant={results().length ? `global-search-result-${active()}` : undefined}
        aria-label="Search sessions and messages" placeholder={scope() === "sessions" ? "Search sessions…" : "Search messages…"}
        value={query()} onInput={event => setQuery(event.currentTarget.value)} onKeyDown={keyDown} />
    </div>
    <div class="global-search-scopes" role="tablist" aria-label="Search scope">
      <For each={scopes}>{item =>
        <Button id={`global-search-tab-${item}`} class="button" role="tab" aria-selected={scope() === item}
          aria-controls="global-search-body" tabIndex={scope() === item ? 0 : -1}
          onKeyDown={event => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const index = event.key === "Home" ? 0 : event.key === "End" ? scopes.length - 1
              : (scopes.indexOf(item) + (event.key === "ArrowRight" ? 1 : scopes.length - 1)) % scopes.length;
            chooseScope(scopes[index]!, false);
          }} onClick={() => chooseScope(item)}>
          {item[0]!.toUpperCase() + item.slice(1)}
        </Button>}</For>
    </div>
    <div id="global-search-body" class="global-search-body" role="tabpanel" aria-labelledby={`global-search-tab-${scope()}`}>
      <div ref={list} id="global-search-results" class="global-search-results" role="listbox"
        aria-label={`${scope()} results`} aria-busy={loading()}>
        <For each={results()}>{(result, index) =>
          <button id={`global-search-result-${index()}`} role="option" aria-selected={active() === index()}
            class="inventory-row global-search-result" data-kind={scope()} tabIndex={-1} title={result.detail} aria-description={result.detail}
            onPointerMove={event => { if (event.pointerType !== "touch") setActive(index()); }} onClick={result.run}>
            <Show when={result.session && sessionIndicator(result.session)}>{indicator =>
              <span class="session-indicator" role="img" aria-label={indicator().label} title={indicator().label} data-state={indicator().state} />
            }</Show>
            <span class="global-search-result-title">{result.title}</span>
            <Show when={result.session}>{session => <>
              <span class="global-search-project">{session().project}</span>
              <span class="global-search-updated">
                <Show when={session().historyUpdatedAt} fallback={<span title="No history update recorded">—</span>}>{timestamp =>
                  <time dateTime={timestamp()}>{formatSearchTime(timestamp())}</time>
                }</Show>
              </span>
            </>}</Show>
          </button>}</For>
      </div>
      <Show when={loading() && !error()}>
        <LoadingPlaceholder variant="overlay" class="global-search-loading" label="Searching messages" />
      </Show>
      <Show when={(!results().length && !loading()) || error()}>
        <EmptyState layout="overlay" class="global-search-empty" role={error() ? "alert" : "status"}
          title={error() || (scope() === "messages" && !view.selected ? "Select a session to search its messages." : query().trim() ? "No results"
            : scope() === "messages" ? "Search this conversation" : "No sessions available")} />
      </Show>
    </div>
  </Modal>;
}
