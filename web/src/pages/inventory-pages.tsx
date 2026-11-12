import { For, Show } from "solid-js";
import { Button, Icon } from "../components/index.tsx";
import { view } from "../app/state.ts";
import type { ApplicationActions } from "../app/contracts.ts";

export function NotificationsPage(props: { actions: () => ApplicationActions }) {
  return <section id="notifications-page" class="page-panel notifications-page" role="tabpanel" aria-labelledby="notifications-tab" hidden={view.page !== "notifications"}>
    <header class="inventory-heading"><h1>Notifications</h1><span class="inventory-summary">{view.notifications.sessions.length} pending · {view.notifications.unread} unread</span></header>
    <Show when={!view.notifications.sessions.length && !view.notifications.completed.length}>
      <div class="empty-workspace"><Icon name="notifications" /><span class="field-help">No notifications. Enable “Notify when finish” from a session's menu.</span></div>
    </Show>
    <Show when={view.notifications.sessions.length}>
      <h2 class="notification-section-heading">Needs attention</h2>
      <div class="notification-list"><For each={view.notifications.sessions}>{session =>
        <Button class="notification-item" data-session-id={session.id} onClick={() => props.actions().selectSession(session.id)}>
          <span class="session-indicator" data-state="attention" aria-hidden="true" />
          <span class="notification-copy"><strong>{session.title}</strong><span class="field-help">{session.status}<Show when={session.machine}> · {session.machine}</Show></span></span>
          <Icon name="arrow" />
        </Button>
      }</For></div>
    </Show>
    <Show when={view.notifications.completed.length}>
      <h2 class="notification-section-heading">Finished working</h2>
      <div class="notification-list"><For each={view.notifications.completed}>{notice =>
        <div class="notification-completed" data-read={notice.read}>
          <Button class="notification-item" data-session-id={notice.sessionId} onClick={() => props.actions().openCompletion(notice)}>
            <Icon name="check" /><span class="notification-copy"><strong>{notice.title}</strong>
              <span class="field-help">Finished working · {new Date(notice.at).toLocaleString()}</span></span><Icon name="arrow" />
          </Button>
          <Button class="button icon-button" aria-label={`Dismiss notification for ${notice.title}`} onClick={() => props.actions().dismissCompletion(notice.key)}><Icon name="close" /></Button>
        </div>
      }</For></div>
    </Show>
  </section>;
}
