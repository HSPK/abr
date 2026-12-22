import { createSignal, Show } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { bindSearchTimeZone, searchTimeZone, searchTimeZones } from "./search-time-zone.ts";
import { view } from "../../app/state.ts";
import { pwaView } from "../pwa/platform.ts";
import { confirmSessionClose, setConfirmSessionClose } from "../sessions/close-confirmation.tsx";
import { SessionLaunchSettingsPanel } from "../sessions/launch-settings.tsx";
import { activeDraft } from "../sessions/conversation-drafts.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import "./settings.css";
import { UpdateRow } from "./update-row.tsx";

declare const __ABR_WEB_BUILD__: { version: string; git?: string; builtAt: string };
const { version, git, builtAt } = __ABR_WEB_BUILD__;

function LauncherSettings(props: { actions: ApplicationActions }) {
  const [selected, setSelected] = createSignal(activeDraft()?.machineId ?? view.target.machineId ?? view.selectedMachine ??
    view.machine.all.find(machine => machine.connected)?.id);
  const machine = () => view.machine.all.find(item => item.id === selected());
  return <div class="settings-launcher">
    <div class="settings-row">
      <span class="settings-row-copy"><strong>New sessions</strong></span>
      <SelectControl id="settings-launch-machine" label="Launch machine" value={selected()} onChange={setSelected} sameWidth={false}
        options={view.machine.all.map(item => ({ value: item.id, label: item.alias || item.hostname || item.id }))} />
    </div>
    <SessionLaunchSettingsPanel launcherOnly machineId={selected() ?? ""} online={!!machine()?.connected} active actions={props.actions} />
  </div>;
}

export function SettingsPage(props: { actions: () => ApplicationActions }) {
  const setTimeZone = bindSearchTimeZone(message => props.actions().notify(message));
  const https = () => location.protocol === "https:";

  return (
    <section id="settings-page" class="page-panel settings-page" role="region" aria-labelledby="settings-heading" hidden={view.page !== "settings"}>
      <header class="panel-header inventory-heading settings-header">
        <h1 id="settings-heading">Settings</h1>
        <Button class="button icon-button" aria-label="Close settings" onClick={() => props.actions().closeSettings()}>
          <Icon name="close" />
        </Button>
      </header>

      <div class="settings-scroll">
        <div class="settings-sections">
          <section class="settings-group" aria-labelledby="settings-appearance-heading">
            <h2 id="settings-appearance-heading" class="settings-group-title">Appearance</h2>
            <div class="settings-rows">
              <div class="settings-row">
                <div class="settings-row-copy">
                  <strong>Theme</strong>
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
            </div>
          </section>

          <section class="settings-group" aria-labelledby="settings-sessions-heading">
            <h2 id="settings-sessions-heading" class="settings-group-title">Sessions</h2>
            <div class="settings-rows">
              <Show when={view.page === "settings" && view.machine.all.length}><LauncherSettings actions={props.actions()} /></Show>
              <div class="settings-row">
                <span class="settings-row-copy"><strong>Search result time zone</strong></span>
                <div class="settings-row-control">
                  <SelectControl id="search-time-zone" label="Search result time zone" options={searchTimeZones}
                    value={searchTimeZone()} onChange={setTimeZone} sameWidth={false} />
                </div>
              </div>
              <label class="settings-row">
                <span class="settings-row-copy"><strong>Confirm before closing a session</strong></span>
                <input type="checkbox" checked={confirmSessionClose()}
                  onChange={event => setConfirmSessionClose(event.currentTarget.checked, props.actions().notify)} />
              </label>
            </div>
          </section>

          <section class="settings-group" aria-labelledby="settings-app-heading">
            <h2 id="settings-app-heading" class="settings-group-title">Application</h2>
            <div class="settings-rows">
              <div class="settings-row">
                <div class="settings-row-copy">
                  <strong>Web version</strong>
                  <p class="settings-desc">Built <time dateTime={builtAt}>{builtAt.slice(0, 19).replace("T", " ")} UTC</time></p>
                </div>
                <code class="settings-code">v{version}{git && ` · ${git}`}</code>
              </div>
              <UpdateRow request={action => props.actions().updateRequest(action)} webVersion={version} notify={message => props.actions().notify(message)} />
              <div class="settings-row">
                <div class="settings-row-copy">
                  <strong>Install abr</strong>
                  <Show when={!pwaView.installed}>
                    <Show
                      when={pwaView.ios}
                      fallback={
                        <Show
                          when={!pwaView.secure}
                          fallback={
                            <Show when={!pwaView.canPrompt}>
                              <p class="settings-desc">Use your browser menu to add abr to your home screen.</p>
                            </Show>
                          }
                        >
                          <p class="settings-desc">Requires HTTPS or localhost.</p>
                        </Show>
                      }
                    >
                      <p class="settings-desc">
                        {pwaView.iosSafari
                          ? "In Safari, tap Share then Add to Home Screen."
                          : "Open in Safari, then tap Share and Add to Home Screen."}
                      </p>
                    </Show>
                  </Show>
                </div>
                <div class="settings-row-control">
                  <Button
                    id="install-app"
                    class="button secondary settings-action"
                    disabled={pwaView.installed || (!pwaView.secure && !pwaView.ios)}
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
            <div class="settings-rows">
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
