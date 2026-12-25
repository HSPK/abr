import { For, Show, batch, createEffect, createMemo, createRenderEffect, createSelector, createSignal, indexArray, on, onCleanup, onMount, untrack, type JSX } from "solid-js";
import { Button, EmptyState, Icon, LoadingPlaceholder, Modal } from "../../components/index.ts";
import { SearchInput } from "../../components/search-input.tsx";
import { SessionIndicator } from "../../components/session-indicator.tsx";
import { closeDialog, openDialog, setView, view } from "../../app/state.ts";
import type { ApplicationActions, GlobalSessionResult } from "../../app/contracts.ts";
import type { NavigationEntry } from "../../../../src/protocol/navigation-protocol.ts";
import { filterMachines, sessionIndicator } from "../../domain/model.ts";
import { nextTabIndex } from "../../shared/tab-navigation.ts";
import { IssueStatusIcon } from "../projects/issues-fields.tsx";
import type { createIssueInventory, IssueMatch } from "../sessions/issue-inventory.tsx";
import { formatSearchTime } from "../settings/search-time-zone.ts";
import { scheduleMessageSearch } from "../timeline/navigation-model.ts";
import "./panel.css";

const scopes = ["sessions", "messages", "issues", "machines", "connections"] as const;
type Scope = typeof scopes[number];
type Result = { kind: "sessions"; session: GlobalSessionResult } |
  (IssueMatch & { kind: "issues"; id: string }) |
  { kind: "machines" | "connections"; id: string; title: string; detail: string };

function sameRows(previous: readonly unknown[], next: readonly unknown[]) {
  return previous.length === next.length && previous.every((row, index) => row === next[index]);
}

export function GlobalSearch(props: { actions: () => ApplicationActions; issues: ReturnType<typeof createIssueInventory> }) {
  const [scope, setScope] = createSignal<Scope>("sessions");
  const [query, setQuery] = createSignal("");
  const search = createMemo(() => query().trim());
  const filter = createMemo(() => search().toLowerCase());
  const [composing, setComposing] = createSignal(false);
  const [messages, setMessages] = createSignal<NavigationEntry[]>([]);
  const [messageLoading, setLoading] = createSignal(false);
  const [messageError, setError] = createSignal("");
  const [active, setActive] = createSignal(0);
  const isActive = createSelector(active);
  let list: HTMLDivElement | undefined;
  let committed = false;
  const connections = () => view.signedIn && view.dialogs["global-search-dialog"] && scope() === "connections"
    ? props.actions().teamsConnection.panel : undefined;
  const loading = () => scope() === "issues" ? props.issues.loading() : connections()?.view.loading ?? messageLoading();
  const issueFailure = () => scope() === "issues" && props.issues.failed();
  const error = () => connections()?.view.error || connections()?.view.accounts?.error || messageError();
  createEffect(on(() => view.page === "connections" || view.sidebarGroups.connections && view.sidebarExpanded ? undefined : connections(),
    panel => { if (panel) void panel.refresh(); }));
  const results = createMemo<Result[]>((previous) => {
    if (!view.signedIn || !view.dialogs["global-search-dialog"] || scope() === "messages") return [];
    const visible = new Map(previous.map(row => [row.kind === "sessions" ? row.session.id : row.id, row]));
    if (scope() === "sessions") {
      view.inventoryRevision; view.target.generation;
      return props.actions().globalSessions(filter()).map((session): Result => {
        const row = visible.get(session.id);
        if (row?.kind === "sessions") {
          const last = row.session;
          if (last.title === session.title && last.project === session.project && last.machine === session.machine &&
              last.historyUpdatedAt === session.historyUpdatedAt && last.status === session.status && last.statusTone === session.statusTone) return row;
        }
        return { kind: "sessions", session };
      });
    }
    if (scope() === "issues") return props.issues.search(filter()).map((issue): Result => {
      const id = `${issue.project}:${issue.issue}`;
      const row = visible.get(id);
      return row?.kind === "issues" && row.title === issue.title && row.status === issue.status && row.detail === issue.detail
        ? row : { kind: "issues", id, ...issue };
    });
    function workspaceRow(kind: "machines" | "connections", id: string, title: string, detail: string): Result {
      const row = visible.get(id);
      return row?.kind === kind && row.title === title && row.detail === detail ? row : { kind, id, title, detail };
    }
    if (scope() === "machines") return filterMachines(view.machine.all, { query: filter() }).map(machine =>
      workspaceRow("machines", machine.id, machine.alias || machine.hostname || machine.id, machine.hostname || machine.id));
    const panel = connections();
    return panel ? panel.accountIds(filter()).map(id => workspaceRow("connections", id, panel.accountLabel(id), "Teams")) : [];
  }, [], { equals: sameRows });
  function openResult(result: Result) {
    closeDialog("global-search-dialog");
    if (result.kind === "sessions") {
      if (props.actions().openWorkspace("sessions")) props.actions().selectSession(result.session.id);
      return;
    }
    if (result.kind === "issues") return props.actions().openProject(result.project, result.issue);
    if (result.kind === "machines") setView("selectedMachine", result.id);
    else setView("selectedAccount", result.id);
    props.actions().openWorkspace(result.kind);
  }
  function chooseScope(next: Scope, focusInput = true) {
    batch(() => { setScope(next); setActive(0); setError(""); });
    queueMicrotask(() => document.getElementById(focusInput ? "global-search-input" : `global-search-tab-${next}`)?.focus({ preventScroll: true }));
  }
  function updateQuery(value: string) {
    if (value === query()) return;
    // Reconcile retained rows with the new selection, not the previous query's index.
    batch(() => { setQuery(value); setActive(0); });
  }
  const resultCount = createMemo(() => scope() === "messages" ? messageLoading() ? 0 : messages().length : results().length);
  function openMessage(index: number) {
    const message = messages()[index];
    if (!messageLoading() && message && props.actions().openWorkspace("sessions")) props.actions().openGlobalMessage(message.sequence);
  }
  function SearchResultRow(row: {
    index: number; kind: Scope; title: string; detail: string; onOpen: () => void; children?: JSX.Element;
  }) {
    return <button id={`global-search-result-${row.index}`} role="option" aria-selected={isActive(row.index)}
      class="inventory-row global-search-result" data-kind={row.kind} tabIndex={-1} title={row.detail} aria-description={row.detail}
      onPointerMove={event => { if (event.pointerType !== "touch") setActive(row.index); }} onClick={row.onOpen}>
      {row.children}
      <span class="global-search-result-title">{row.title}</span>
    </button>;
  }
  function MessageResults() {
    // Keep up to one page of buttons while refining. Only the current prefix belongs in the listbox.
    const count = createMemo(() => messages().length);
    const rows = createMemo<Pick<NavigationEntry, "timestamp" | "preview">[]>(previous => {
      let next = previous;
      messages().forEach(({ timestamp, preview }, index) => {
        const row = previous[index];
        if (row && row.timestamp === timestamp && row.preview === preview) return;
        if (next === previous) next = previous.slice();
        next[index] = { timestamp, preview };
      });
      return next;
    }, []);
    const buttons = createMemo(indexArray(rows, (message, index) => {
      const detail = createMemo(() => formatSearchTime(message().timestamp));
      return <SearchResultRow index={index} kind="messages" title={message().preview} detail={detail()}
        onOpen={() => openMessage(index)} /> as HTMLButtonElement;
    }), [], { equals: sameRows });
    // Only the suffix changes length. Insert a new page together without moving retained options.
    let mounted = 0;
    createRenderEffect(() => {
      const next = count(), options = buttons();
      if (next > mounted) list!.append(...options.slice(mounted, next));
      while (mounted > next) options[--mounted]!.remove();
      mounted = next;
    });
    onCleanup(() => {
      const options = buttons();
      while (mounted) options[--mounted]!.remove();
    });
    return null;
  }
  createRenderEffect(() => {
    const open = view.dialogs["global-search-dialog"] === true;
    if (!open) return;
    setScope(untrack(() => view.issueSidebar.active) ? "issues" : "sessions");
    setQuery(""); setComposing(false); setMessages([]); setError(""); setActive(0);
  });
  createEffect(() => {
    setView("searchingIssues", view.signedIn && !!view.dialogs["global-search-dialog"] && scope() === "issues");
  });
  createEffect(() => {
    const open = view.dialogs["global-search-dialog"] === true;
    const term = open && scope() === "messages" ? search() : "";
    if (!term || composing()) {
      setMessages([]); setLoading(false); setError(""); return;
    }
    view.selectedId; view.target.generation;
    const cached = props.actions().cachedGlobalMessages(term);
    setError("");
    if (cached) { setMessages(cached); setLoading(false); return; }
    const pending = untrack(messageLoading);
    setLoading(true);
    const controller = new AbortController();
    const { signal } = controller;
    const read = async () => {
      if (signal.aborted) return;
      try {
        const result = await props.actions().globalMessages(term, signal);
        if (!signal.aborted) batch(() => { setMessages(result); setLoading(false); });
      } catch (failure) {
        if (!signal.aborted) batch(() => {
          setMessages([]); setError(failure instanceof Error ? failure.message : "Message search failed"); setLoading(false);
        });
      }
    };
    const timer = committed ? undefined : scheduleMessageSearch(pending, read);
    if (committed) void read();
    onCleanup(() => { clearTimeout(timer); controller.abort(); });
  });
  createEffect(() => { query(); scope(); if (list) list.scrollTop = 0; });
  createEffect(on(resultCount, count => { if (active() >= count) setActive(0); }));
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
    if (composing()) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const count = resultCount();
      if (count > 1) {
        const index = (active() + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
        setActive(index);
        list?.children[index]?.scrollIntoView({ block: "nearest", behavior: "instant" });
      }
    } else if (event.key === "Enter") {
      if (scope() === "messages") { event.preventDefault(); openMessage(active()); return; }
      const result = results()[active()];
      if (result) { event.preventDefault(); openResult(result); }
    }
  }
  return <Modal id="global-search-dialog" class="global-search-dialog" title="Search"
    initialFocus="global-search-input" closeLabel="Close search">
    <div class="global-search-input-row">
      <Icon name="search" />
      <SearchInput id="global-search-input" class="global-search-input" maxLength={256}
        role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="global-search-results"
        aria-activedescendant={resultCount() ? `global-search-result-${active()}` : undefined}
        aria-label={`Search ${scope()}`} placeholder={`Search ${scope()}…`}
        value={query()} onInput={event => {
          committed = event.inputType === "insertFromPaste" || (event.data?.length ?? 0) > 1;
          updateQuery(event.currentTarget.value);
        }} onKeyDown={keyDown}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={event => batch(() => {
          committed = true;
          updateQuery(event.currentTarget.value); setComposing(false);
        })} />
    </div>
    <div class="global-search-scopes" role="tablist" aria-label="Search scope">
      <For each={scopes}>{(item, index) =>
        <Button id={`global-search-tab-${item}`} class="button" role="tab" aria-selected={scope() === item}
          aria-controls="global-search-body" tabIndex={scope() === item ? 0 : -1}
          onKeyDown={event => {
            const next = nextTabIndex(event.key, index(), scopes.length);
            if (next === -1) return;
            event.preventDefault();
            chooseScope(scopes[next]!, false);
          }} onClick={() => chooseScope(item)}>
          {item[0]!.toUpperCase() + item.slice(1)}
        </Button>}</For>
    </div>
    <div id="global-search-body" class="global-search-body" role="tabpanel" aria-labelledby={`global-search-tab-${scope()}`}>
      <div ref={list} id="global-search-results" class="global-search-results" role="listbox"
        aria-label={`${scope()} results`} aria-busy={loading()} inert={messageLoading()}>
        <For each={results()}>{(result, index) => {
          const session = result.kind === "sessions" ? result.session : undefined;
          const detail = result.kind === "sessions" ? createMemo(() => {
            const { project, machine, historyUpdatedAt } = result.session;
            return [project, machine, historyUpdatedAt && formatSearchTime(historyUpdatedAt)].filter(Boolean).join(" · ");
          }) : () => result.detail;
          return <SearchResultRow index={index()} kind={result.kind} detail={detail()} onOpen={() => openResult(result)}
            title={result.kind === "sessions" ? result.session.title || "Untitled session" : result.title}>
            {result.kind === "issues" && <>
              <IssueStatusIcon status={result.status} />
              <span class="issue-key">{result.key}</span>
            </>}
            <Show when={session && sessionIndicator(session)}>{indicator =>
              <SessionIndicator state={indicator().state} label={indicator().label} title={indicator().label} />
            }</Show>
          </SearchResultRow>;
        }}</For>
        <Show when={scope() === "messages"}><MessageResults /></Show>
      </div>
      <Show when={issueFailure()}>
        <Button class="button text-button" onClick={() => setView("projectRefresh", n => n + 1)}>Could not load some projects. Retry</Button>
      </Show>
      <div hidden={!loading() || !!error() || scope() === "issues" && resultCount() > 0}>
        <LoadingPlaceholder variant="overlay" class="global-search-loading" label={`Searching ${scope()}`} />
      </div>
      <EmptyState layout="overlay" class="global-search-empty" role={error() ? "alert" : "status"}
        hidden={!error() && (loading() || resultCount() > 0 || issueFailure())}
        title={error() || (scope() === "messages" && !view.selected ? "Select a session to search its messages." : search() ? "No results"
          : scope() === "messages" ? "Search this conversation" : `No ${scope()} available`)} />
    </div>
  </Modal>;
}
