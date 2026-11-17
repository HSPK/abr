import { For, Show } from "solid-js";
import { Button, Icon } from "../components/index.tsx";
import { view } from "../app/state.ts";
import type { ApplicationActions } from "../app/contracts.ts";
import "../features/notifications/panel.css";

export function NotificationsPage(props: { actions: () => ApplicationActions }) {
  const summary = () => [
    view.notifications.sessions.length ? `${view.notifications.sessions.length} pending` : "",
    view.notifications.unread ? `${view.notifications.unread} unread` : "",
  ].filter(Boolean).join(" · ") || "No new notifications";
  return <section id="notifications-page" class="page-panel notifications-page" role="tabpanel" aria-labelledby="notifications-tab" hidden={view.page !== "notifications"}>
    <div class="notifications-scroll">
      <div class="notifications-inbox">
        <header class="notifications-heading">
          <span class="notifications-heading-icon"><Icon name="notifications" /></span>
          <div><h1>Notifications</h1><p class="notifications-summary">{summary()}</p></div>
        </header>
        <Show when={!view.notifications.sessions.length && !view.notifications.completed.length}>
          <div class="notifications-empty" role="status">
            <span class="notifications-empty-icon"><Icon name="check" /></span>
            <h2>You're all caught up</h2>
            <p>No requests or completion updates right now.</p>
            <small>Enable “Notify when finish” in a session's menu to get completion updates here.</small>
          </div>
        </Show>
        <div class="notification-sections">
          <Show when={view.notifications.sessions.length}>
            <section class="notification-section" aria-labelledby="notifications-attention-heading">
              <h2 id="notifications-attention-heading" class="notification-section-heading">Needs attention <span class="notification-count">{view.notifications.sessions.length}</span></h2>
              <ul class="notification-list"><For each={view.notifications.sessions}>{session =>
                <li class="notification-row">
                  <Button class="notification-item" data-session-id={session.id} onClick={() => props.actions().selectSession(session.id)}>
                    <span class="notification-leading"><Icon name="messages" /></span>
                    <span class="notification-copy">
                      <span class="notification-title">{session.title}</span>
                      <span class="notification-meta">
                        <span class="notification-status"><span class="session-indicator" data-state="attention" aria-hidden="true" />{session.status}</span>
                        <Show when={session.machine}><span class="notification-machine" title={session.machine}>{session.machine}</span></Show>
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
                      <span class="notification-title">{notice.title}</span>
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
                    title="Dismiss notification" onClick={() => props.actions().dismissCompletion(notice.key)}><Icon name="close" /></Button>
                </li>
              }</For></ul>
            </section>
          </Show>
        </div>
      </div>
    </div>
  </section>;
}
