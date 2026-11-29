import { For, Show } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { view, setRunningMarkStyle } from "../../app/state.ts";
import { pwaView } from "../pwa/platform.ts";
import { RUNNING_MARK_OPTIONS } from "../../shared/running-style.ts";
import { RunningMark } from "../timeline/running-mark.tsx";
import type { ApplicationActions } from "../../app/contracts.ts";
import "./settings.css";

function permissionSummary() {
  if (pwaView.permission === "unsupported") return "Unavailable — HTTPS or a supported browser is required";
  if (pwaView.permission === "default") return "Not requested";
  return pwaView.permission;
}

function workerSummary() {
  if (pwaView.worker === "ready") return { label: "Active", state: "ok" };
  if (pwaView.worker === "starting") return { label: "Starting\u2026", state: "warn" };
  if (pwaView.worker === "error") return { label: "Needs attention", state: "error" };
  return { label: "Unavailable", state: "muted" };
}

export function SettingsPage(props: { actions: () => ApplicationActions }) {
  const https = () => location.protocol === "https:";
  const worker = () => workerSummary();
  const notificationsEnabled = () => pwaView.permission === "granted" && pwaView.worker === "ready";

  return (
    <section id="settings-page" class="page-panel settings-page" role="region" aria-labelledby="settings-heading" hidden={view.page !== "settings"}>
      <header class="inventory-heading settings-header">
        <h1 id="settings-heading">Settings</h1>
        <Button class="button icon-button" aria-label="Close settings" onClick={() => props.actions().closeSettings()}>
          <Icon name="close" />
        </Button>
      </header>

      <div class="settings-scroll">
        <div class="settings-sections">
          <section class="settings-group" aria-labelledby="settings-appearance-heading">
            <h2 id="settings-appearance-heading" class="settings-group-title">Appearance</h2>
            <div class="settings-card">
              <div class="settings-row">
                <div class="settings-row-copy">
                  <strong>Theme</strong>
                  <p class="settings-desc">Choose light or dark mode for this browser.</p>
                </div>
                <div class="settings-row-control">
                  <Button
                    id="theme-toggle"
                    class="button secondary settings-action"
                    aria-label={view.theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                  >
                    <Icon id="theme-sun" name="sun" hidden={view.theme === "dark"} />
                    <Icon id="theme-moon" name="moon" hidden={view.theme !== "dark"} />
                    <span>{view.theme === "dark" ? "Dark" : "Light"}</span>
                  </Button>
                </div>
              </div>

              <div class="settings-row settings-row-stack">
                <div class="settings-row-copy">
                  <strong>Running indicator</strong>
                  <p class="settings-desc">Motion style shown while Copilot or a subagent is working.</p>
                </div>
                <div class="running-style-grid" role="group" aria-label="Running indicator style">
                  <For each={RUNNING_MARK_OPTIONS}>
                    {option => {
                      const selected = () => view.runningMarkStyle === option.id;
                      return (
                        <button
                          type="button"
                          class="running-style-option"
                          data-running-option={option.id}
                          aria-pressed={selected()}
                          onClick={() => setRunningMarkStyle(option.id)}
                        >
                          <div class="running-style-preview">
                            <Show when={view.page === "settings"}>
                              <div class="running-style-sample" data-running-style={option.id}>
                                <RunningMark style={option.id} decorative />
                                <span class="running-style-sample-time">3m 12s</span>
                              </div>
                            </Show>
                            <Show when={selected()}>
                              <span class="running-style-check" aria-hidden="true">
                                <Icon name="check" />
                              </span>
                            </Show>
                          </div>
                          <span class="running-style-meta">
                            <strong>{option.label}</strong>
                            <span>{option.description}</span>
                          </span>
                        </button>
                      );
                    }}
                  </For>
                </div>
              </div>
            </div>
          </section>

          <section class="settings-group" aria-labelledby="settings-notifications-heading">
            <h2 id="settings-notifications-heading" class="settings-group-title">Notifications</h2>
            <div class="settings-card">
              <div class="settings-row">
                <div class="settings-row-copy">
                  <strong>System alerts</strong>
                  <p id="notification-permission" class="settings-desc">
                    Permission: <span class="settings-status-value" data-state={pwaView.permission}>{permissionSummary()}</span>
                  </p>
                </div>
                <div class="settings-row-control">
                  <Button
                    id="enable-notifications"
                    class="button secondary settings-action"
                    disabled={pwaView.permission === "unsupported" || notificationsEnabled()}
                    onClick={() => void props.actions().pwa.enableNotifications()}
                  >
                    <Icon name="notifications" />
                    <span>{notificationsEnabled() ? "Enabled" : "Enable"}</span>
                  </Button>
                </div>
              </div>

              <div class="settings-row settings-row-note">
                <div class="settings-row-copy">
                  <div class="settings-inline-status" role="status">
                    <span class="settings-dot" data-state={worker().state} aria-hidden="true" />
                    <span>Background alerts: <strong>{worker().label}</strong></span>
                  </div>
                  <p class="settings-desc">
                    Completion watches configured through the CLI can show system alerts and appear in Notifications.
                    Keep abr open; closing every tab/app stops monitoring. Notifications contain session titles, not replies.
                  </p>
                  <p class="notice danger settings-alert" role="alert" hidden={!pwaView.error}>{pwaView.error}</p>
                </div>
              </div>
            </div>
          </section>

          <section class="settings-group" aria-labelledby="settings-app-heading">
            <h2 id="settings-app-heading" class="settings-group-title">Application</h2>
            <div class="settings-card">
              <div class="settings-row">
                <div class="settings-row-copy">
                  <strong>Install abr</strong>
                  <p class="settings-desc">
                    {pwaView.installed
                      ? "abr is installed on this device."
                      : !pwaView.secure
                        ? "Open abr over HTTPS or localhost to install it."
                        : "Add abr as an app window. A server connection is required; conversations are not cached offline."}
                  </p>
                </div>
                <div class="settings-row-control">
                  <Button
                    id="install-app"
                    class="button secondary settings-action"
                    disabled={!pwaView.secure || pwaView.installed}
                    onClick={() => void props.actions().pwa.install()}
                  >
                    <Icon name={pwaView.installed ? "check" : "plus"} />
                    <span>{pwaView.installed ? "Installed" : "Install app"}</span>
                  </Button>
                </div>
              </div>
            </div>
          </section>

          <section class="settings-group" aria-labelledby="settings-connection-heading">
            <h2 id="settings-connection-heading" class="settings-group-title">Connection</h2>
            <div class="settings-card">
              <div class="settings-row">
                <div class="settings-row-copy">
                  <strong>Server</strong>
                  <p id="transport-status" class="settings-desc">
                    {https() ? "HTTPS / WSS · Encrypted in transit" : "HTTP · Not encrypted in transit"}
                  </p>
                </div>
                <div class="settings-row-control">
                  <code id="connection-origin" class="settings-code">{location.origin}</code>
                </div>
              </div>

              <div class="settings-row">
                <div class="settings-row-copy">
                  <strong>Live link</strong>
                  <p id="connection-latency" class="settings-desc">{view.connection.label}</p>
                </div>
                <div class="settings-row-control">
                  <span class="settings-link-badge" data-state={view.connection.connected ? "ok" : view.connection.reconnecting ? "warn" : "muted"}>
                    <span class="settings-dot" data-state={view.connection.connected ? "ok" : view.connection.reconnecting ? "warn" : "muted"} aria-hidden="true" />
                    <span>{view.connection.connected ? "Connected" : view.connection.reconnecting ? "Reconnecting" : "Offline"}</span>
                  </span>
                </div>
              </div>

              <div class="settings-row">
                <div class="settings-row-copy">
                  <strong>Browser session</strong>
                  <p class="settings-desc">Revoke this browser&rsquo;s authenticated session cookie.</p>
                </div>
                <div class="settings-row-control">
                  <Button id="disconnect" class="button secondary settings-action" disabled={view.auth.busy}>
                    <Icon name="logout" />
                    <span>{view.auth.signout}</span>
                  </Button>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>
    </section>
  );
}
