import { For, Show, createMemo, createRenderEffect } from "solid-js";
import { unwrap } from "solid-js/store";
import { Button, Icon } from "../../components/index.ts";
import { navigationBucketIndex, navigationView as nav, type NavigationBucket, type UserNavigationActions } from "./navigation-model.ts";
import "./navigation.css";

function overviewMarkers(track: HTMLElement, buckets: () => NavigationBucket[], current: () => number, preview: () => number) {
  const markers: HTMLSpanElement[] = [];
  let previous: NavigationBucket[] = [], selected = -1, hovered = -1;
  function highlight(key: "current" | "preview", old: number, index: number) {
    if (old !== index) {
      if (markers[old]) markers[old].dataset[key] = "false";
      if (markers[index]) markers[index].dataset[key] = "true";
    }
    return index;
  }
  createRenderEffect(() => {
    const next = buckets();
    if (next !== previous) {
      while (markers.length > next.length) markers.pop()!.remove();
      next.forEach(({ position, start, end }, index) => {
        const old = previous[index];
        const marker = markers[index] ??= <span class="overview-marker" aria-hidden="true"
          data-current="false" data-preview="false" /> as HTMLSpanElement;
        if (position !== old?.position) marker.style.top = `calc(50% + ${position}px)`;
        if (start !== old?.start) marker.dataset.start = String(start);
        if (end !== old?.end) marker.dataset.end = String(end);
      });
    }
    selected = highlight("current", selected, current());
    hovered = highlight("preview", hovered, preview());
    // Set geometry off the live rail and insert the entire new range in one mutation.
    if (next.length > previous.length) track.append(...markers.slice(previous.length));
    previous = next;
  });
}

export function UserNavigation(props: { actions: () => UserNavigationActions; hidden: boolean }) {
  const buckets = createMemo(() => unwrap(nav.buckets));
  const currentIndex = createMemo(() => {
    const sequence = nav.currentSequence;
    return sequence === null ? -1 : navigationBucketIndex(buckets(), sequence, "sequence");
  });
  const previewIndex = createMemo(() => {
    const preview = nav.previewOrdinal;
    return preview === null ? -1 : navigationBucketIndex(buckets(), preview, "ordinal");
  });
  const current = createMemo(() => buckets()[currentIndex()]);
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
      ref={track => overviewMarkers(track, buckets, currentIndex, previewIndex)}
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
      <Show when={nav.total === null && nav.loading}><span class="overview-loading" aria-hidden="true" /></Show>
      <Show when={nav.total === null && !nav.loading}><span class="overview-marker overview-placeholder" aria-hidden="true" /></Show>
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
          value={nav.query} onInput={event => {
            if (!event.isComposing && event.currentTarget.value !== nav.query) {
              props.actions().search(event.currentTarget.value, event.inputType === "insertFromPaste" || (event.data?.length ?? 0) > 1);
            }
          }}
          onCompositionEnd={event => props.actions().search(event.currentTarget.value, true)} />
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
