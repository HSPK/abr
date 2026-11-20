import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { view } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Button, Icon } from "../../components/index.tsx";
import { sessionIndicator } from "../../domain/model.ts";
import { cancelled } from "../timeline/history-validation.ts";
import { boardGroups, previewKey, type BoardSession } from "./model.ts";
import type { BoardPreview } from "./previews.ts";
import "./style.css";

export function BoardsPage(props: { actions: () => ApplicationActions }) {
  return <section id="boards-page" class="page-panel boards-page" role="tabpanel" aria-labelledby="boards-tab" hidden={view.page !== "boards"}>
    <Show when={view.signedIn && view.page === "boards"}><BoardContents actions={props.actions} /></Show>
  </section>;
}

function BoardContents(props: { actions: () => ApplicationActions }) {
  const [visible, setVisible] = createSignal(!document.hidden);
  const [tick, setTick] = createSignal(0);
  const [groups, setGroups] = createStore<ReturnType<typeof boardGroups>>([]);
  createEffect(() => setGroups(reconcile(boardGroups(view.boards.sessions), { key: "id" })));
  onMount(() => {
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
    const timer = setInterval(() => { if (!document.hidden) setTick(value => value + 1); }, 30_000);
    onCleanup(() => { clearInterval(timer); document.removeEventListener("visibilitychange", visibility); });
  });
  return <>
    <header class="boards-heading"><h1>Boards</h1><span class="field-help">{view.boards.sessions.length} sessions</span></header>
    <Show when={groups.length} fallback={<p class="empty-copy">No sessions registered. Connect a machine and load the abr extension.</p>}>
      <For each={groups}>{group =>
        <section class="board-section" aria-label={`${group.machine} / ${group.label}`} data-project-id={group.id}>
          <header class="board-section-heading"><h2><span>{group.machine}</span><span aria-hidden="true"> / </span>{group.label}</h2>
            <span class="field-help" title={group.path}>{group.path}</span></header>
          <div class="board-grid"><For each={group.sessions}>{session =>
            <BoardPanel session={session} actions={props.actions} active={visible() && view.connection.connected} tick={tick()} />
          }</For></div>
        </section>
      }</For>
    </Show>
  </>;
}

function BoardPanel(props: { session: BoardSession; actions: () => ApplicationActions; active: boolean; tick: number }) {
  let panel!: HTMLElement;
  const [visible, setVisible] = createSignal(false);
  const [retry, setRetry] = createSignal(0);
  const [preview, setPreview] = createSignal<BoardPreview>();
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const indicator = createMemo(() => sessionIndicator(props.session));
  let binding = "";
  let lastRetry = 0;
  let lastRefresh = view.boards.refresh;
  let wasActive = props.active;
  let wasConnected = props.session.connected;
  let wasMachineConnected = props.session.machineConnected;
  let forceRead = false;
  onMount(() => {
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)),
      { root: document.getElementById("boards-page") });
    observer.observe(panel);
    onCleanup(() => observer.disconnect());
  });
  createEffect(() => {
    previewKey(props.session);
    const key = JSON.stringify([props.session.id, props.session.generation]);
    forceRead ||= retry() !== lastRetry || view.boards.refresh !== lastRefresh ||
      !wasActive && props.active || !wasConnected && props.session.connected || !wasMachineConnected && props.session.machineConnected;
    lastRetry = retry();
    lastRefresh = view.boards.refresh;
    wasActive = props.active;
    wasConnected = props.session.connected;
    wasMachineConnected = props.session.machineConnected;
    props.tick;
    if (binding !== key) { binding = key; setPreview(undefined); setError(""); }
    if (!props.active || !visible() || !props.session.readable || !props.session.machineConnected) { setLoading(false); return; }
    const controller = new AbortController();
    const session = { ...props.session };
    setLoading(true);
    setError("");
    void props.actions().boardPreviews.read(session, controller.signal, forceRead).then(result => {
      if (!controller.signal.aborted) { forceRead = false; setPreview(result); }
    }).catch(error => {
      if (!controller.signal.aborted && !cancelled(error)) setError("History preview unavailable. Retry or open the session.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    onCleanup(() => controller.abort());
  });
  return <article ref={panel} class="board-panel" data-session-id={props.session.id} aria-label={props.session.title}>
    <header>
      <Button class="board-open" onClick={() => props.actions().selectSession(props.session.id)} title={props.session.title}>
        <span class="session-indicator" data-state={indicator().state} role="img" aria-label={indicator().label} />
        <span>{props.session.title}</span>
      </Button>
      <Button class="button icon-button" aria-label={props.session.starred ? "Unstar session" : "Star session"}
        aria-pressed={props.session.starred} onClick={() => void props.actions().toggleFavorite({ kind: "session", sessionId: props.session.id })}>
        <Icon name="star" />
      </Button>
    </header>
    <div class="board-panel-meta"><span>{props.session.status}</span><span title={props.session.model}>{props.session.model}</span></div>
    <Button class="board-preview" aria-label={`Open ${props.session.title}`} onClick={() => props.actions().selectSession(props.session.id)}>
      {preview()?.text || (!props.session.readable ? "History is not available for this session."
        : error() || (!props.active || !props.session.machineConnected ? "Waiting for connection."
          : loading() || !preview() ? "Loading latest reply…"
            : preview()?.earlier ? "Open the session to read earlier replies." : "No assistant reply yet."))}
    </Button>
    <footer><span class="field-help" role="status">{!props.session.machineConnected ? "Machine offline" : error() && preview()?.text ? "Preview update failed" : loading() ? "Updating…" : "Latest reply"}</span>
      <Button class="button icon-button" aria-label="Refresh preview" title="Refresh preview"
        disabled={!props.active || !props.session.machineConnected || !props.session.readable || loading()} onClick={() => setRetry(value => value + 1)}><Icon name="refresh" /></Button>
      <Button class="button icon-button" aria-label="Open session" title="Open session" onClick={() => props.actions().selectSession(props.session.id)}><Icon name="arrow" /></Button>
    </footer>
  </article>;
}
