import { Show, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup, onMount } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import { Button, EmptyState, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { cancelled } from "./history-validation.ts";
import { createRenderer } from "./renderer.tsx";
import { TimelineController } from "./controller.ts";
import type { PanelServices } from "./panel-services.ts";
import type { TimelineUI } from "./types.ts";
import type { Session } from "../../domain/model.ts";
import { createInteractionState, InteractionController } from "../interactions/controller.ts";
import { InteractionPanel } from "../interactions/panel.tsx";
import "./panel.css";
import "./panel-detail.css";

export interface PanelHistoryControls {
  refresh(): void;
  reading: boolean;
  available: boolean;
}

export function SessionConversation(props: {
  sessionId: string; generation: string; title: string; active: boolean; services: PanelServices;
  onControls?(controls: PanelHistoryControls | undefined): void;
}) {
  let root!: HTMLDivElement, detailHost!: HTMLDivElement, timeline: TimelineController | undefined;
  const id = createUniqueId();
  const [session, setSession] = createSignal<Session>();
  const generation = createMemo(() => session()?.generation);
  const [draft, setDraft] = createSignal("");
  const [error, setError] = createSignal("");
  const [subscriptionError, setSubscriptionError] = createSignal("");
  const [commandError, setCommandError] = createSignal("");
  const [sending, setSending] = createSignal(false);
  const [connected, setConnected] = createSignal(false);
  const [availability, setAvailability] = createSignal<"ready" | "offline" | "unavailable">("unavailable");
  const [live, setLive] = createSignal(false);
  const [hasHistory, setHasHistory] = createSignal(false);
  const [firstMessage, setFirstMessage] = createSignal(false);
  const [booted, setBooted] = createSignal(false);
  const [reading, setReading] = createSignal(false);
  const [sourceIssue, setSourceIssue] = createSignal("");
  const [readError, setReadError] = createSignal("");
  const [pendingInput, setPendingInput] = createSignal(false);
  const [inputExpanded, setInputExpanded] = createSignal(false);
  const interactions = new InteractionController({
    state: createInteractionState(),
    request: (path, options) => options?.method === "POST" ? props.services.context.request(path, options) : props.services.queue.read(path, options),
    onError: error => props.services.context.disconnect(failureMessage(error)),
  });
  let composing = false, disposed = false, queued = false, running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let subscribe: (() => void) | undefined;
  const ready = () => props.active && connected() && session()?.connected && !session()?.restarting && session()?.capabilities.prompt && !sending();
  const issue = () => readError() || sourceIssue();
  const busy = () => availability() === "ready" && reading() && !issue();
  const initialLoading = () => !hasHistory() && availability() === "ready" && !issue() && !booted() && !firstMessage();
  const emptyTitle = () => availability() === "offline" ? "Machine offline"
    : availability() === "unavailable" || issue() ? "History unavailable" : "No messages yet";
  const emptyDetail = () => availability() === "offline" ? "History will load after reconnecting."
    : availability() === "unavailable" ? "This session does not provide readable history."
      : issue() || "";
  const notice = () => availability() === "offline" ? "Machine offline"
    : availability() === "unavailable" || issue() ? "History unavailable" : "";
  createEffect(on(() => [pendingInput(), generation()] as const, () => setInputExpanded(false)));
  function updateHistoryState() {
    if (!timeline || disposed) return;
    const invitingFirstMessage = Boolean(connected() && timeline.firstMessageReady());
    setFirstMessage(invitingFirstMessage);
    setHasHistory(timeline.list.items.length > 0);
    setBooted(timeline.booted);
    setReading(timeline.busy || timeline.filling || timeline.pendingDetails.size > 0);
    setSourceIssue(timeline.sourceUnavailable && !timeline.ui["history-source-notice"].hidden && !invitingFirstMessage ? timeline.ui["history-source-message"].textContent ?? "" : "");
    timeline.ui.events.setAttribute("aria-busy", String(busy()));
    props.onControls?.({ refresh: retry, reading: reading(), available: availability() === "ready" });
  }
  function schedule(delay = 40) {
    if (disposed || running || timer || !props.active || availability() !== "ready") return;
    timer = setTimeout(() => { timer = undefined; void sync(); }, delay);
  }
  function invalidate(read = true, readInteractions = read) {
    if (disposed) return;
    const wasAvailable = availability() === "ready", wasLive = live();
    const observed = props.services.session(props.sessionId);
    const next = observed?.generation === props.generation ? observed : undefined;
    setSession(next);
    setConnected(Boolean(next && props.services.connected(props.sessionId)));
    setAvailability(next ? props.services.historyAvailability(props.sessionId) : "unavailable");
    setLive(props.services.live());
    const wasEnabled = interactions.view.enabled;
    interactions.setSession(next ?? null, props.active && connected() && !next?.restarting);
    if (readInteractions && wasEnabled && interactions.view.enabled &&
        (interactions.view.waiting || interactions.view.requests.length || interactions.view.error)) void interactions.sync();
    if (next) { setDraft(props.services.draft(next)); setCommandError(props.services.error(next)); }
    if (!read && next && timeline) timeline.session = { ...next };
    timeline?.schedulePaint();
    updateHistoryState();
    if (!read) return;
    queued = true;
    if (!wasAvailable && availability() === "ready" || !wasLive && live()) { clearTimeout(timer); timer = undefined; }
    if (availability() !== "ready") { clearTimeout(timer); timer = undefined; return; }
    schedule();
  }
  async function sync() {
    const current = session();
    if (!timeline || disposed || running || !props.active || availability() !== "ready" || !current?.capabilities.read) return;
    running = true; queued = false;
    try {
      await timeline.sync(current);
      if (disposed) return;
      failures = 0; setReadError("");
      queued ||= Boolean(timeline.moreSync);
    } catch (error) {
      if (disposed || cancelled(error)) return;
      if (error instanceof RequestFailure && error.kind === "auth") props.services.context.disconnect(failureMessage(error));
      else if (!timeline.handleSourceError(error)) {
        console.warn("[abr panel history]", error);
        setReadError("History could not be read. Retrying automatically; nothing was resent.");
        failures++;
        queued = true;
      }
    } finally {
      running = false;
      updateHistoryState();
      if (queued) schedule(failures ? Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5)) : timeline.syncDelay);
      else if (!live() || subscriptionError()) schedule(5000);
    }
  }
  function retry() {
    clearTimeout(timer); timer = undefined;
    subscribe?.(); timeline?.retrySource(); setReadError(""); failures = 0; invalidate();
  }
  onMount(() => {
    const ui = new Proxy({} as TimelineUI, { get: (_target, key) => {
      const element = root.querySelector(`[data-timeline="${String(key)}"]`);
      if (!element) throw new Error(`Missing panel timeline element: ${String(key)}`);
      return element;
    } });
    const services = props.services;
    const renderer = createRenderer(services.context.notify, {
      idPrefix: id, root, inlineDetailHost: detailHost, running: () => connected() && session()?.connected === true && session()?.activity === "running",
      liveProgress: () => session()?.usage?.turn,
      localLink: (sessionId, href) => {
        return generation() && props.sessionId === sessionId ? services.context.localLink?.(sessionId, href) ?? null : null;
      },
      readImage: (entry, image, signal) => services.images.read(entry, image, timeline?.historyEpoch ?? null, signal),
      onToolOpen: (item, force) => timeline?.openTool(item, force),
      onToolRead: (item, force) => timeline?.openTool(item, force, true),
      onToolClose: () => timeline?.closeTool(), onMessageRetry: item => timeline?.messageRecovery.load(item),
      onDismissUnconfirmed: id => services.context.dismiss?.(id),
    });
    timeline = new TimelineController({
      ui, request: services.queue.read, render: renderer, navigation: false, compact: true, outbox: services.context.outbox,
      notify: services.context.notify, onHistoryReset: invalidate,
      onChange: updateHistoryState, onLoadingChange: updateHistoryState,
      onError: (error, options) => {
        if (disposed || cancelled(error)) return;
        if (error instanceof RequestFailure && error.kind === "auth") services.context.disconnect(failureMessage(error));
        else if (!timeline?.handleSourceError(error) && !options?.handledLocally) {
          setReadError("History could not be read. Retry; nothing was resent.");
          updateHistoryState();
        }
      },
    });
    const current = services.session(props.sessionId);
    if (current?.generation === props.generation) { timeline.select(current, false); services.restore(props.sessionId, timeline); }
    let unwatch: (() => void) | undefined;
    subscribe = () => {
      if (unwatch) return;
      try { unwatch = services.watch(props.sessionId, invalidate); setSubscriptionError(""); }
      catch (error) { setSubscriptionError(error instanceof Error ? error.message : "Live history subscription failed."); }
    };
    subscribe();
    invalidate();
    onCleanup(() => {
      disposed = true; clearTimeout(timer); unwatch?.();
      interactions.setSession(null, false);
      props.onControls?.(undefined);
      if (timeline) { services.remember(props.sessionId, timeline); timeline.dispose(); }
      renderer.dispose();
    });
  });
  createEffect(on(() => [props.active, view.connection.connected] as const, ([active]) => {
    if (!timeline) return;
    timeline.setVisible(active);
    if (active) invalidate();
    else {
      interactions.setSession(session() ?? null, false);
      clearTimeout(timer); timer = undefined; timeline.contextController.abort(); timeline.contextController = new AbortController();
    }
  }));
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (composing || sending() || !timeline) return;
    const current = session(), text = draft();
    if (!current || current.generation !== props.generation || !ready() || !text.trim()) return;
    const target = { id: current.id, generation: current.generation };
    setSending(true); setError(""); setCommandError("");
    try { await props.services.context.submit(target, text, timeline); }
    catch (error) { if (!disposed) setError(error instanceof Error ? error.message : failureMessage(error)); }
    finally { if (!disposed) { setSending(false); invalidate(); } }
  }
  return <div ref={root} class="session-conversation"
    data-pending-input={pendingInput()} data-input-expanded={inputExpanded()}>
    <div class="panel-history" inert={inputExpanded()}>
      <Show when={hasHistory() && notice()}><span class="panel-history-notice" role="status" ref={el => textHint(el, issue)}>{notice()}</span></Show>
      <div data-timeline="events" class="events" role="log" aria-live="off" aria-label={`Conversation for ${props.title}`} tabIndex={0}>
        <div data-timeline="history-empty" class="panel-native-empty" />
      </div>
      <Show when={initialLoading()}><LoadingPlaceholder variant="overlay" label="Loading history" /></Show>
      <Show when={!hasHistory() && !initialLoading()}>
        <Show when={firstMessage()} fallback={
          <EmptyState layout="overlay" class="panel-empty" role="status" title={emptyTitle()} message={emptyDetail() || undefined}
            actions={<Show when={availability() === "ready" && issue()}><Button class="button compact" onClick={retry} disabled={reading()}><Icon name="refresh" />Retry history</Button></Show>} />
        }>
          <EmptyState layout="overlay" class="panel-empty panel-first-message" role="status" icon="messages" message="Send a message to start" />
        </Show>
      </Show>
      <div ref={detailHost} class="panel-detail-host" />
    </div>
    <div class="panel-interaction-region">
    <Show when={subscriptionError() || error() || commandError()}><p class="panel-feedback" role="status">{subscriptionError() || error() || commandError()}</p></Show>
    <InteractionPanel compact view={interactions.view} respond={(request, response) => interactions.respond(request, response)} refresh={() => interactions.refresh()}
      onVisibilityChange={setPendingInput} headingActions={
        <Button type="button" class="button icon-button panel-input-expand" aria-label={inputExpanded() ? "Restore conversation history" : "Expand pending input"}
          aria-expanded={inputExpanded()}
          onClick={() => {
            if (!inputExpanded()) timeline?.render.closeToolDialog(false);
            setInputExpanded(value => !value);
          }}><Icon name={inputExpanded() ? "chevron" : "sidebar"} /></Button>
      } />
    <form class="panel-composer" aria-label={`Message ${props.title}`} onSubmit={submit}>
      <input type="text" aria-label={`Message ${props.title}`} value={draft()} maxLength={65536} autocomplete="off"
        placeholder="Message Copilot…" readOnly={!session()?.capabilities.prompt || session()?.restarting || sending()}
        onInput={event => {
          const current = session(); if (!current) return;
          setDraft(event.currentTarget.value); props.services.writeDraft(current, draft()); setError("");
        }}
        onCompositionStart={() => { composing = true; }} onCompositionEnd={() => { composing = false; }}
        onKeyDown={event => {
          if (event.key === "Enter" && (composing || event.isComposing || event.keyCode === 229 || event.repeat)) event.preventDefault();
        }} />
      <Button type="submit" class="button icon-button" aria-label="Send message" disabled={!ready() || !draft().trim()}><Icon name="arrow" /></Button>
    </form>
    </div>
    <div hidden>
      <span data-timeline="history-loading" hidden><span /></span>
      <span data-timeline="history-syncing" hidden />
      <button data-timeline="history-status-retry" hidden />
      <div data-timeline="history-source-notice" hidden><span data-timeline="history-source-message" /><button data-timeline="history-source-retry" /></div>
      <span data-timeline="history-footer"><span data-timeline="history-progress" /></span>
      <div data-timeline="user-message-rail"><div data-timeline="user-overview" />
        <div data-timeline="user-index-panel"><input data-timeline="user-index-search" /><button data-timeline="user-index-close" />
          <div data-timeline="user-message-markers"><span data-timeline="user-index-empty" /></div></div></div>
      <div data-timeline="user-message-preview"><time data-timeline="user-preview-time" /><span data-timeline="user-preview-text" /></div>
      <button data-timeline="workspace-menu-toggle" />
    </div>
  </div>;
}
