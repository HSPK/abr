import { For, Show, createMemo, createRenderEffect } from "solid-js";
import { unwrap } from "solid-js/store";
import { Button, Icon } from "../../components/index.ts";
import { SearchInput } from "../../components/search-input.tsx";
import { navigationBucketIndex, navigationView as nav, type NavigationBucket, type UserNavigationActions } from "./navigation-model.ts";
import "./navigation.css";

function overviewMarkers(track: HTMLElement, buckets: () => NavigationBucket[], current: () => number, preview: () => number) {
  const markers: HTMLSpanElement[] = [];
  const indicator = <span aria-hidden="true" /> as HTMLSpanElement;
  let previous: NavigationBucket[] = [], selected = -1, hovered = -1;
  function highlight(attribute: "data-current" | "data-preview", old: number, index: number) {
    if (old !== index) {
      markers[old]?.setAttribute(attribute, "false");
      markers[index]?.setAttribute(attribute, "true");
    }
    return index;
  }
  createRenderEffect(() => {
    const next = buckets();
    if (!next.length) {
      markers.length = 0;
      previous = next;
      selected = hovered = -1;
      if (nav.total === 0) {
        if (track.firstChild) track.replaceChildren();
      } else {
        // A positive total arrives just before layout supplies the first batch of ticks.
        const name = nav.loading ? "overview-loading" : "overview-marker overview-placeholder";
        if (indicator.className !== name) indicator.className = name;
        if (!indicator.parentNode) track.replaceChildren(indicator);
      }
      return;
    }
    if (next !== previous) {
      while (markers.length > next.length) markers.pop()!.remove();
      // Fixed spacing lets a resize recenter all retained ticks with one style change.
      const first = next[0]!.position;
      if (first !== previous[0]?.position) track.style.setProperty("--overview-first", `${first}px`);
      next.forEach(({ position, start, end }, index) => {
        const old = previous[index];
        const marker = markers[index] ??= <span class="overview-marker" aria-hidden="true"
          data-current="false" data-preview="false" /> as HTMLSpanElement;
        if (!old) marker.style.top = `calc(50% + var(--overview-first) + ${position - first}px)`;
        if (start !== old?.start) marker.setAttribute("data-start", String(start));
        if (end !== old?.end) marker.setAttribute("data-end", String(end));
      });
    }
    selected = highlight("data-current", selected, current());
    hovered = highlight("data-preview", hovered, preview());
    // Set geometry off the live rail and insert the entire new range in one mutation.
    if (!previous.length) track.replaceChildren(...markers);
    else if (next.length > previous.length) track.append(...markers.slice(previous.length));
    previous = next;
  });
}

function OverviewSlider(props: { actions: () => UserNavigationActions }) {
  const buckets = createMemo(() => unwrap(nav.buckets));
  const currentIndex = createMemo<number>(previous => {
    const sequence = nav.currentSequence;
    return sequence === null ? -1 : navigationBucketIndex(buckets(), sequence, "sequence", previous);
  }, -1);
  const previewIndex = createMemo<number>(previous => {
    const preview = nav.previewOrdinal;
    return preview === null ? -1 : navigationBucketIndex(buckets(), preview, "ordinal", previous);
  }, -1);
  const currentRange = createMemo(() => buckets()[currentIndex()], undefined, {
    equals: (a, b) => a?.start === b?.start && a?.end === b?.end,
  });
  const ordinal = () => nav.previewOrdinal ?? currentRange()?.start ?? 1;
  const description = () => {
    const total = nav.total;
    if (total === null) return nav.loading ? "Indexing messages" : "Open message index";
    if (total === 0) return "No user messages";
    const preview = nav.previewOrdinal;
    if (preview !== null) return `Message ${preview} of ${total}`;
    const range = currentRange();
    return range && range.end > range.start ? `Messages ${range.start} to ${range.end} of ${total}` :
      `Message ${range?.start ?? 1} of ${total}`;
  };
  return <div id="user-overview" class="user-overview" role="slider" tabIndex={0} aria-label="Conversation overview"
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
    onKeyDown={event => props.actions().keyDown(event)} />;
}

function LoadingDots() {
  return <><span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" /></>;
}

export function HistoryLoading() {
  return <>
    <div id="history-loading" class="visually-hidden" role="status" hidden><span>Loading conversation…</span></div>
    <div class="history-edge-loading" aria-hidden="true"><LoadingDots /></div>
  </>;
}

export function UserNavigation(props: { actions: () => UserNavigationActions; hidden: boolean }) {
  const range = () => nav.query.trim()
    ? `${nav.matched ?? "…"} ${nav.matched === 1 ? "result" : "results"}`
    : nav.total === null ? "Recent messages" : nav.first === null ? `${nav.total} messages` : `${nav.first}–${nav.last} / ${nav.matched ?? nav.total}`;
  return <nav id="user-message-rail" class="user-message-rail" aria-label="User message navigation"
    hidden={props.hidden || nav.total === 0 && !nav.open} data-total-users={nav.total ?? "unknown"} data-dragging={nav.dragging}>
    <OverviewSlider actions={props.actions} />
    <span id="user-overview-help" class="visually-hidden">Up and down arrows preview messages. Enter jumps. Right arrow opens the message list. Drag to preview, then release to jump. Click to open the message list at that question. Scroll the list in either direction for more messages.</span>
    <div id="user-index-panel" class="user-index-panel" hidden={!nav.open} role="dialog" aria-modal="false" aria-labelledby="user-index-heading">
      <div class="user-index-heading"><h2 id="user-index-heading">Messages</h2>
        <span class="navigation-summary">{range()}</span>
        <Button id="user-index-close" class="button icon-button" aria-label="Close user messages"><Icon name="close" /></Button>
      </div>
      <div class="user-index-search">
        <SearchInput id="user-index-search" aria-label="Find a question" placeholder="Find a question…" maxLength={256}
          value={nav.query} onInput={event => {
            if (!event.isComposing && event.currentTarget.value !== nav.query) {
              props.actions().search(event.currentTarget.value, event.inputType === "insertFromPaste" || (event.data?.length ?? 0) > 1);
            }
          }}
          onCompositionEnd={event => props.actions().search(event.currentTarget.value, true)} />
        <span class="navigation-busy" hidden={!nav.open || !nav.loading || nav.loadingDirection !== null} role="status" aria-label="Loading message index" />
      </div>
      <Show when={nav.error}><div class="navigation-error" role="alert"><span>{nav.error}</span>
        <Button class="button compact" onClick={() => props.actions().retry()}>Retry</Button></div></Show>
      <div class="user-index-list">
        <div id="user-message-markers" class="user-message-markers" inert={!!nav.query.trim() && nav.matched === null}>
          <p id="user-index-empty" class="empty-state empty-copy empty-state-overlay">Loading messages…</p>
        </div>
        <For each={["older", "newer"] as const}>{direction =>
          <div class="navigation-edge-loading" data-direction={direction} hidden={nav.loadingDirection !== direction}
            role="status" aria-label={direction === "older" ? "Loading earlier messages" : "Loading later messages"}>
            <LoadingDots />
          </div>
        }</For>
      </div>
    </div>
  </nav>;
}
