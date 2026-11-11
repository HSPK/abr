import { For, Show } from "solid-js";
import { Button, Icon } from "../components/index.tsx";
import { view } from "../app/state.ts";
import type { ApplicationActions } from "../app/contracts.ts";

export function NotificationsPage(props: { actions: Pick<ApplicationActions, "selectSession"> }) {
  return <section id="notifications-page" class="page-panel notifications-page" role="tabpanel" aria-labelledby="notifications-tab" hidden={view.page !== "notifications"}>
    <header class="inventory-heading"><h1>Notifications</h1><span class="inventory-summary">{view.notifications.sessions.length} pending</span></header>
    <Show when={view.notifications.sessions.length} fallback={<div class="empty-workspace"><Icon name="notifications" /><span class="field-help">No sessions need attention.</span></div>}>
      <div class="notification-list"><For each={view.notifications.sessions}>{session =>
        <Button class="notification-item" data-session-id={session.id} onClick={() => props.actions.selectSession(session.id)}>
          <span class="session-indicator" data-state="attention" aria-hidden="true" />
          <span class="notification-copy"><strong>{session.title}</strong><span class="field-help">{session.status}<Show when={session.machine}> · {session.machine}</Show></span></span>
          <Icon name="arrow" />
        </Button>
      }</For></div>
    </Show>
  </section>;
}
