import { For, Show, createEffect, on, onMount } from "solid-js";
import type { ApplicationActions } from "../../app/contracts.ts";
import { setView, view } from "../../app/state.ts";
import { Button, EmptyState, Icon } from "../../components/index.ts";
import { InventoryRow, InventorySidebar } from "../../components/inventory.tsx";
import { formatTimestamp } from "../../shared/format.ts";
import "./inbox.css";

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
function timestamp(value: string) {
  const at = new Date(value);
  return (at.toDateString() === new Date().toDateString() ? time : date).format(at);
}

export function InboxPage(props: { actions: () => ApplicationActions }) {
  const inbox = props.actions().inbox;
  const data = inbox.data;
  const item = inbox.selected;
  let list!: HTMLDivElement, content!: HTMLDivElement;
  onMount(() => inbox.restoreScroll(list));
  const back = () => setView("inboxItem", null);
  const busy = () => inbox.saving() !== undefined;
  const canOpen = () => view.inventorySessions.some(session => session.id === item()?.sessionId);
  createEffect(on(() => view.inboxItem, (sequence, previous) => {
    if (sequence) content.scrollTop = 0;
    else if (previous && view.page === "inbox") list.querySelector<HTMLElement>(`[data-sequence="${previous}"]`)?.focus({ preventScroll: true });
  }, { defer: true }));
  function page(older: boolean) {
    const edge = older ? data.items.at(-1) : data.items[0];
    inbox.navigate(edge ? older ? { before: edge.sequence } : { after: edge.sequence } : {});
    list.scrollTop = 0;
  }
  return <section id="inbox-page" class="page-panel inbox-page" aria-labelledby="inbox-tab"
    data-compact={view.compact} data-detail={!!view.inboxItem}
    onKeyDown={event => { if (event.key === "Escape" && !view.sidebar) back(); }}>
    <InventorySidebar class="inbox-list" aria-label="Notifications" loading={inbox.loading() && !data.items.length}>
      <header class="panel-header inbox-heading">
        <h1>{view.inboxArchived ? "Archived" : "Inbox"}</h1>
        <Show when={data.newer || data.older}>
          <Button class="button icon-button" aria-label="Newer notifications" disabled={!data.newer} onClick={() => page(false)}><Icon name="arrow-up" /></Button>
          <Button class="button icon-button" aria-label="Older notifications" disabled={!data.older} onClick={() => page(true)}><Icon name="arrow-down" /></Button>
        </Show>
        <Button class="button icon-button" aria-label={view.inboxArchived ? "Show inbox" : "Show archived notifications"}
          onClick={() => { setView({ inboxArchived: !view.inboxArchived, inboxItem: null }); list.scrollTop = 0; }}>
          <Icon name={view.inboxArchived ? "inbox" : "archive"} />
        </Button>
      </header>
      <div class="inbox-scroll" ref={list}>
        <div class="inventory-list">
          <For each={data.items}>{row =>
            <InventoryRow class="inbox-row" title={row.title} selected={view.inboxItem === row.sequence}
              indicator={row.unread ? { state: "unread", label: "Unread" } : undefined}
              data-sequence={row.sequence} onClick={() => setView("inboxItem", row.sequence)}
              meta={<>
                <time dateTime={row.createdAt} title={formatTimestamp(row.createdAt)}>{timestamp(row.createdAt)}</time>
                <span class="inbox-preview">{row.body}</span>
              </>} />
          }</For>
        </div>
        <Show when={!data.items.length && !inbox.failed() && !inbox.loading()}>
          <EmptyState icon={view.inboxArchived ? "archive" : "inbox"}
            message={view.inboxArchived ? "No archived notifications" : "No notifications"} />
        </Show>
      </div>
    </InventorySidebar>
    <section class="inbox-detail" aria-label="Notification details">
      <header class="panel-header" classList={{ "inbox-heading": view.compact }}>
        <Show when={view.compact}>
          <Button class="button icon-button" aria-label="Back to notifications" onClick={back}><Icon name="back" /></Button>
        </Show>
        <Show when={item()}>{row => <>
          <Button class="button inbox-source" disabled={!canOpen()} aria-label="Open session"
            onClick={() => props.actions().selectSession(row().sessionId)}>
            <Icon name="messages" /><span>{row().sessionTitle || "Untitled session"}</span><Icon name="arrow" />
          </Button>
          <Show when={!row().archived}>
            <Button class="button icon-button" disabled={busy()} aria-label={row().unread ? "Mark as read" : "Mark as unread"}
              onClick={() => void inbox.change({ sequence: row().sequence, action: row().unread ? "read" : "unread" })}>
              <Icon name={row().unread ? "mail-open" : "mail"} />
            </Button>
          </Show>
          <Button class="button icon-button" disabled={busy()} aria-label={row().archived ? "Restore notification" : "Archive notification"}
            onClick={() => void inbox.change({ sequence: row().sequence, action: row().archived ? "restore" : "archive" })}>
            <Icon name={row().archived ? "restore" : "archive"} />
          </Button>
        </>}</Show>
      </header>
      <div class="inbox-scroll" ref={content}>
        <Show when={item()} fallback={<EmptyState icon="inbox" loading={inbox.loading()}
          message={view.inboxItem ? "Notification unavailable" : "Select a notification"} />}>{row =>
          <article>
            <time dateTime={row().createdAt}>{formatTimestamp(row().createdAt)}</time>
            <h2>{row().title}</h2>
            <p>{row().body}</p>
          </article>
        }</Show>
      </div>
    </section>
    <Show when={inbox.failed()}>
      <div role="alert" class="inbox-error">Inbox could not sync.
        <Button class="button secondary" onClick={inbox.retry}>Retry</Button>
      </div>
    </Show>
  </section>;
}
