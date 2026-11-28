import { Button, Icon } from "../../components/index.tsx";
import { view } from "../../app/state.ts";
import { pwaView } from "../pwa/platform.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import "./settings.css";

export function SettingsPage(props: { actions: () => ApplicationActions }) {
  return <section id="settings-page" class="page-panel settings-page" role="region" aria-labelledby="settings-heading" hidden={view.page !== "settings"}>
    <header class="inventory-heading"><h1 id="settings-heading">Settings</h1>
      <Button class="button icon-button" aria-label="Close settings" onClick={() => props.actions().closeSettings()}><Icon name="close" /></Button>
    </header>
    <div class="settings-sections">
      <section class="settings-section"><h2>Appearance</h2><p class="field-help">Choose the theme for this browser.</p>
        <Button id="theme-toggle" class="button secondary" aria-label={view.theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}>
          <Icon id="theme-sun" name="sun" hidden={view.theme === "dark"} /><Icon id="theme-moon" name="moon" hidden={view.theme !== "dark"} />
          {view.theme === "dark" ? "Dark theme" : "Light theme"}
        </Button>
      </section>
      <section class="settings-section"><h2>Install abr</h2>
        <p class="field-help">{pwaView.installed ? "abr is installed." : !pwaView.secure
          ? "Open abr over HTTPS or localhost to install it."
          : "Install abr from your browser menu or add it to your home screen."}</p>
        <Button id="install-app" class="button secondary" disabled={!pwaView.secure || pwaView.installed}
          onClick={() => void props.actions().pwa.install()}><Icon name="plus" />{pwaView.installed ? "Installed" : "Install app"}</Button>
        <p class="field-help">A server connection is required. Conversation content is not cached offline.</p>
      </section>
      <section class="settings-section"><h2>Notifications</h2>
        <p id="notification-permission" class="field-help">System permission: {pwaView.permission === "unsupported" ? "Unavailable — HTTPS or a supported browser is required"
          : pwaView.permission === "default" ? "Not requested" : pwaView.permission === "granted" ? "Allowed" : "Blocked"}.</p>
        <Button id="enable-notifications" class="button secondary" disabled={pwaView.permission === "unsupported" || pwaView.permission === "granted" && pwaView.worker === "ready"}
          onClick={() => void props.actions().pwa.enableNotifications()}><Icon name="notifications" />
          {pwaView.permission === "granted" && pwaView.worker === "ready" ? "System notifications enabled" : "Enable system notifications"}</Button>
        <p class="field-help">Completion watches configured through the CLI can show system alerts and appear in the Notifications page.
          Keep abr open; closing every tab/app stops monitoring. Notifications contain session titles, not replies.</p>
        <p class="field-help" role="status">Background alerts: {pwaView.worker === "ready" ? "Active"
          : pwaView.worker === "starting" ? "Starting…" : pwaView.worker === "error" ? "Needs attention" : "Unavailable"}</p>
        <p class="notice danger" role="alert" hidden={!pwaView.error}>{pwaView.error}</p>
      </section>
      <section class="settings-section"><h2>Connection</h2>
        <code id="connection-origin">{location.origin}</code>
        <p id="transport-status" class="field-help">{location.protocol === "https:" ? "HTTPS / WSS · Encrypted in transit" : "HTTP · Not encrypted in transit"}</p>
        <p id="connection-latency" class="field-help">{view.connection.label}</p>
        <Button id="disconnect" class="button secondary" disabled={view.auth.busy}><Icon name="logout" />{view.auth.signout}</Button>
      </section>
    </div>
  </section>;
}
