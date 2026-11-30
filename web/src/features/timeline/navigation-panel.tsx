import { For, Show, createMemo } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { navigationView as nav, type UserNavigationActions } from "./navigation-model.ts";
import "./navigation.css";

export function UserNavigation(props: { actions: () => UserNavigationActions; hidden: boolean }) {
  const current = createMemo(() => nav.buckets.find(bucket => nav.currentSequence !== null &&
    bucket.entry.sequence <= nav.currentSequence && nav.currentSequence < bucket.nextSequence));
  const ordinal = () => nav.previewOrdinal ?? current()?.start ?? 1;
  const description = () => nav.total === null ? nav.loading ? "Indexing messages" : "Open message index" : nav.total === 0 ? "No user messages" :
    nav.previewOrdinal !== null ? `Message ${nav.previewOrdinal} of ${nav.total}` :
      current() && current()!.end > current()!.start ? `Messages ${current()!.start} to ${current()!.end} of ${nav.total}` :
        `Message ${ordinal()} of ${nav.total}`;
  const range = () => nav.query.trim()
    ? `${nav.matched ?? "…"} ${nav.matched === 1 ? "result" : "results"}`
    : nav.total === null ? "Recent messages" : nav.first === null ? `${nav.total} messages` : `${nav.first}–${nav.last} / ${nav.matched ?? nav.total}`;
  return <nav id="user-message-rail" class="user-message-rail" aria-label="User message navigation"
    hidden={props.hidden || nav.total === 0 && !nav.open} data-total-users={nav.total ?? "unknown"} data-dragging={nav.dragging}>
    <div id="user-overview" class="user-overview" role="slider" tabIndex={0} aria-label="Conversation overview"
      aria-orientation="vertical" aria-valuemin={1} aria-valuemax={Math.max(1, nav.total ?? 1)}
      aria-valuenow={ordinal()} aria-valuetext={description()} aria-disabled={nav.total === 0}
      aria-controls="events user-index-panel" aria-describedby="user-overview-help" aria-keyshortcuts="ArrowRight" aria-haspopup="dialog"
      onPointerDown={event => props.actions().pointerDown(event)}
      onPointerMove={event => props.actions().pointerMove(event)}
      onPointerUp={event => props.actions().pointerUp(event)}
      onPointerCancel={() => props.actions().pointerCancel()}
      onLostPointerCapture={() => props.actions().pointerCancel()}
      onPointerLeave={() => props.actions().pointerLeave()}
      onBlur={() => props.actions().pointerLeave()}
      onKeyDown={event => props.actions().keyDown(event)}>
      <For each={nav.buckets}>{bucket =>
        <span class="overview-marker" aria-hidden="true" style={{ top: `calc(50% + ${bucket.position}px)` }}
          data-start={bucket.start} data-end={bucket.end}
          data-current={current()?.start === bucket.start}
          data-preview={nav.previewOrdinal !== null && nav.previewOrdinal >= bucket.start && nav.previewOrdinal <= bucket.end} />
      }</For>
      <Show when={nav.loading && nav.total === null}><span class="overview-loading" aria-hidden="true" /></Show>
      <Show when={!nav.loading && nav.total === null}><span class="overview-marker overview-placeholder" aria-hidden="true" /></Show>
    </div>
    <span id="user-overview-help" class="visually-hidden">Up and down arrows preview messages. Enter jumps. Right arrow opens the message list. Drag to preview, then release to jump. Click to open the message list at that question. Scroll the list in either direction for more messages.</span>
    <div id="user-index-panel" class="user-index-panel" hidden={!nav.open} role="dialog" aria-modal="false" aria-labelledby="user-index-heading">
      <div class="user-index-heading"><h2 id="user-index-heading">Messages</h2>
        <span class="navigation-summary">{range()}</span>
        <Button id="user-index-close" class="button icon-button" aria-label="Close user messages"><Icon name="close" /></Button>
      </div>
      <div class="user-index-search">
        <input id="user-index-search" type="search" aria-label="Find a question" placeholder="Find a question…" maxLength={256}
          autocomplete="off" spellcheck={false}
          value={nav.query} onInput={event => props.actions().search(event.currentTarget.value)} />
        <span class="navigation-busy" hidden={!nav.loading || nav.loadingDirection !== null} role="status" aria-label="Loading message index" />
      </div>
      <Show when={nav.error}><div class="navigation-error" role="alert"><span>{nav.error}</span>
        <Button class="button compact" onClick={() => props.actions().retry()}>Retry</Button></div></Show>
      <div class="user-index-list">
        <div id="user-message-markers" class="user-message-markers"><p id="user-index-empty" class="empty-state empty-copy empty-state-overlay">Loading messages…</p></div>
        <For each={["older", "newer"] as const}>{direction =>
          <div class="navigation-edge-loading" data-direction={direction} hidden={nav.loadingDirection !== direction}
            role="status" aria-label={direction === "older" ? "Loading earlier messages" : "Loading later messages"}>
            <span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" />
          </div>
        }</For>
      </div>
    </div>
  </nav>;
}
