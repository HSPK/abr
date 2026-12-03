import { createEffect, createSignal, For, Show } from "solid-js";
import { textHint } from "../../shared/text-hint.ts";
import { Button, EmptyState, Icon } from "../../components/index.ts";
import { InventorySidebar } from "../../components/inventory.tsx";
import { view } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { PaneResize, paneWidth } from "../../components/pane-resize.tsx";
import "./panel.css";

export function NotificationsPage(props: { actions: () => ApplicationActions }) {
  const [preferred, setPreferred] = createSignal<number | null>(null);
  let container!: HTMLElement;
  const size = paneWidth(() => container, preferred, 268, 220, 480, 332);
  createEffect(() => { if (!view.signedIn) setPreferred(null); });
  const summary = () => [
    view.notifications.sessions.length ? `${view.notifications.sessions.length} pending` : "",
    view.notifications.unread ? `${view.notifications.unread} unread` : "",
  ].filter(Boolean).join(" · ") || "No new notifications";
  return <section ref={container} id="notifications-page" class="page-panel notifications-page" role="tabpanel" aria-labelledby="notifications-tab"
    style={{ "--notification-sidebar-width": `${size.width()}px` }} data-compact={view.compact} hidden={view.page !== "notifications"}>
    <div class="notifications-sidebar-shell">
      <InventorySidebar id="notification-list-panel" class="notifications-inbox" aria-label="Notification browser">
        <header class="notifications-heading">
          <h1>Notifications</h1><p class="notifications-summary">{summary()}</p>
        </header>
        <div class="notifications-scroll">
          <Show when={!view.notifications.sessions.length && !view.notifications.completed.length}>
            <EmptyState class="notifications-empty" role="status" message="You're all caught up" />
          </Show>
          <Show when={view.notifications.sessions.length || view.notifications.completed.length}>
          <div class="notification-sections">
            <Show when={view.notifications.sessions.length}>
              <section class="notification-section" aria-labelledby="notifications-attention-heading">
                <h2 id="notifications-attention-heading" class="notification-section-heading">Needs attention <span class="notification-count">{view.notifications.sessions.length}</span></h2>
                <ul class="notification-list"><For each={view.notifications.sessions}>{session =>
                  <li class="notification-row">
                    <Button class="notification-item" data-session-id={session.id} onClick={() => props.actions().selectSession(session.id)}>
                      <span class="notification-leading"><Icon name="messages" /></span>
                      <span class="notification-copy">
                        <span class="notification-title" ref={textHint}>{session.title}</span>
                        <span class="notification-meta">
                          <span class="notification-status"><span class="session-indicator" data-state="attention" aria-hidden="true" />{session.status}</span>
                          <Show when={session.machine}><span class="notification-machine" ref={textHint}>{session.machine}</span></Show>
                        </span>
                      </span>
                      <span class="notification-open"><Icon name="forward" /></span>
                    </Button>
                  </li>
                }</For></ul>
              </section>
            </Show>
            <Show when={view.notifications.completed.length}>
              <section class="notification-section" aria-labelledby="notifications-completed-heading">
                <h2 id="notifications-completed-heading" class="notification-section-heading">Finished working <span class="notification-count">{view.notifications.completed.length}</span></h2>
                <ul class="notification-list"><For each={view.notifications.completed}>{notice =>
                  <li class="notification-row notification-completed" data-read={notice.read}>
                    <Button class="notification-item" data-session-id={notice.sessionId} onClick={() => props.actions().openCompletion(notice)}>
                      <span class="notification-leading"><Icon name="check" /></span>
                      <span class="notification-copy">
                        <span class="notification-title" ref={textHint}>{notice.title}</span>
                        <span class="notification-meta">
                          <span class="notification-status"><span class="session-indicator" data-state={notice.read ? "idle" : "unread"} aria-hidden="true" />{notice.read ? "Read" : "Unread"}</span>
                          <time dateTime={notice.at} title={new Date(notice.at).toLocaleString()}>
                            {new Date(notice.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                          </time>
                        </span>
                      </span>
                      <span class="notification-open"><Icon name="forward" /></span>
                    </Button>
                    <Button class="button icon-button notification-dismiss" aria-label={`Dismiss notification for ${notice.title}`}
                      onClick={() => props.actions().dismissCompletion(notice.key)}><Icon name="close" /></Button>
                  </li>
                }</For></ul>
              </section>
            </Show>
          </div>
          </Show>
        </div>
      </InventorySidebar>
      <PaneResize label="Resize notification list" controls="notification-list-panel notification-detail" width={size.width()}
        min={size.min} max={size.max()} preferred={preferred()} change={setPreferred}
        disabled={view.compact || view.page !== "notifications" || !view.signedIn} />
    </div>
    <section id="notification-detail" class="notification-detail" aria-label="Notification details">
      <EmptyState message={view.notifications.sessions.length || view.notifications.completed.length
        ? "Select a notification to open its session." : "You're all caught up"} />
    </section>
  </section>;
}
