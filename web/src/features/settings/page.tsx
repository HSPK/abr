import { createEffect, createMemo, createSignal, onCleanup, Show, type JSX } from "solid-js";
import { Button, Icon, PreferenceRow } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { bindSearchTimeZone, searchTimeZone, searchTimeZones } from "./search-time-zone.ts";
import { view, type ModelOption } from "../../app/state.ts";
import { pwaView } from "../pwa/platform.ts";
import { closePreferenceError, confirmSessionClose, setConfirmSessionClose } from "../sessions/close-confirmation.tsx";
import { SessionLaunchSettingsPanel } from "../sessions/launch-settings.tsx";
import { activeDraft } from "../sessions/conversation-drafts.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import "./settings.css";
import { UpdateRow } from "./update-row.tsx";

declare const __ABR_WEB_BUILD__: { version: string; git?: string; builtAt: string };
const { version, git, builtAt } = __ABR_WEB_BUILD__;

function SettingsSection(props: { id: string; title: string; children: JSX.Element }) {
  return <section class="settings-group" aria-labelledby={props.id}>
    <h2 id={props.id}>{props.title}</h2>
    <div class="settings-rows">{props.children}</div>
  </section>;
}

function LauncherSettings(props: { actions: ApplicationActions }) {
  const [selected, setSelected] = createSignal(activeDraft()?.machineId ?? view.target.machineId ?? view.selectedMachine ??
    view.machine.all.find(machine => machine.connected)?.id);
  const machine = () => view.machine.all.find(item => item.id === selected());
  const catalog = createMemo(() => machine()?.connected ? props.actions.machineModelSource(selected()!) : undefined, undefined, {
    equals: (a, b) => a?.source?.id === b?.source?.id && a?.source?.generation === b?.source?.generation && a?.cached?.models === b?.cached?.models,
  });
  const [models, setModels] = createSignal<ModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = createSignal(false);
  const [modelHint, setModelHint] = createSignal("");
  createEffect(() => {
    const { source, cached } = catalog() ?? {};
    const rows = source?.models ?? cached?.models ?? [];
    setModels(rows);
    setModelsLoading(!!source);
    setModelHint(!source && !rows.length ? "Open a Copilot session on this machine to load its models." : "");
    if (!source) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    void props.actions.machineModels(source, rows, controller.signal).then(result => {
      if (!controller.signal.aborted) setModels(result);
    }).catch(() => {
      if (!controller.signal.aborted) setModelHint("Could not load models. Reopen Settings to retry.");
    }).finally(() => {
      if (!controller.signal.aborted) setModelsLoading(false);
    });
  });
  return <>
    <PreferenceRow label="Launch machine" for="settings-launch-machine">
      <SelectControl id="settings-launch-machine" label="Launch machine" value={selected()} onChange={setSelected} contentClass="form-select-menu"
        options={view.machine.all.map(item => ({ value: item.id, label: item.alias || item.hostname || item.id }))} />
    </PreferenceRow>
    <SessionLaunchSettingsPanel launcherOnly machineId={selected() ?? ""} online={!!machine()?.connected}
      active actions={props.actions} models={models()} modelsLoading={modelsLoading()} modelHint={modelHint()} />
  </>;
}

export function SettingsPage(props: { actions: () => ApplicationActions }) {
  const [zoneError, setZoneError] = createSignal("");
  const setTimeZone = bindSearchTimeZone(setZoneError);
  const https = location.protocol === "https:";
  const connection = () => view.connection.connected ? "connected" : view.connection.reconnecting ? "reconnecting" : "offline";
  const installHelp = () => {
    if (pwaView.installed) return;
    if (pwaView.ios) return pwaView.iosSafari ? "In Safari, tap Share then Add to Home Screen." : "Open in Safari, then tap Share and Add to Home Screen.";
    if (!pwaView.secure) return "Requires HTTPS or localhost.";
    if (!pwaView.canPrompt) return "Use your browser menu to add erga to your home screen.";
  };

  return <section id="settings-page" class="page-panel settings-page" role="region" aria-labelledby="settings-heading" hidden={view.page !== "settings"}>
    <header class="panel-header inventory-heading settings-header">
      <h1 id="settings-heading">Settings</h1>
      <Button class="button icon-button" aria-label="Close settings" onClick={() => props.actions().closeSettings()}>
        <Icon name="close" />
      </Button>
    </header>

    <div class="settings-scroll">
      <div class="settings-sections">
        <SettingsSection id="settings-appearance-heading" title="Appearance">
          <PreferenceRow label="Theme" for="theme-toggle">
            <Button id="theme-toggle" class="button secondary"
              aria-label={view.theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}>
              <Icon id="theme-sun" name="sun" hidden={view.theme === "dark"} />
              <Icon id="theme-moon" name="moon" hidden={view.theme !== "dark"} />
              <span>{view.theme === "dark" ? "Dark" : "Light"}</span>
            </Button>
          </PreferenceRow>
        </SettingsSection>

        <SettingsSection id="settings-sessions-heading" title="Sessions">
          <Show when={view.page === "settings" && view.machine.all.length}><LauncherSettings actions={props.actions()} /></Show>
          <PreferenceRow label="Search result time zone" for="search-time-zone"
            description={<Show when={zoneError()}><p class="field-help" role="alert">{zoneError()}</p></Show>}>
            <SelectControl id="search-time-zone" label="Search result time zone" options={searchTimeZones}
              value={searchTimeZone()} onChange={setTimeZone} contentClass="form-select-menu" />
          </PreferenceRow>
          <label class="preference-row">
            <span class="preference-copy"><span class="preference-label">Confirm before closing a session</span>
              <Show when={closePreferenceError()}><span class="field-help" role="alert">{closePreferenceError()}</span></Show>
            </span>
            <input type="checkbox" role="switch" checked={confirmSessionClose()} aria-label="Confirm before closing a session"
              onChange={event => setConfirmSessionClose(event.currentTarget.checked)} />
          </label>
        </SettingsSection>

        <SettingsSection id="settings-app-heading" title="Application">
          <UpdateRow request={action => props.actions().updateRequest(action)} webVersion={version} notify={message => props.actions().notify(message)} />
          <PreferenceRow label="Web version"
            description={<p class="field-help">Built <time dateTime={builtAt}>{builtAt.slice(0, 19).replace("T", " ")} UTC</time></p>}>
            <code class="settings-code">v{version}{git && ` · ${git}`}</code>
          </PreferenceRow>
          <PreferenceRow label="Install erga"
            description={<Show when={installHelp()}>{help => <p class="field-help">{help()}</p>}</Show>}>
            <Button id="install-app" class="button secondary" disabled={pwaView.installed || !pwaView.canPrompt}
              onClick={() => void props.actions().pwa.install()}>
              <Icon name={pwaView.installed ? "check" : "plus"} />
              <span>{pwaView.installed ? "Installed" : "Install app"}</span>
            </Button>
          </PreferenceRow>
        </SettingsSection>

        <SettingsSection id="settings-connection-heading" title="Connection">
          <PreferenceRow label="Server" description={<p id="transport-status" class="field-help">
            {https ? "HTTPS / WSS · Encrypted in transit" : "HTTP · Not encrypted in transit"}
          </p>}>
            <code id="connection-origin" class="settings-code">{location.origin}</code>
          </PreferenceRow>
          <PreferenceRow label="Live link" description={<p id="connection-latency" class="field-help">{view.connection.label}</p>}>
            <span class={`connection-state ${connection()}`}>
              <span class="connection-light" aria-hidden="true" />
              {connection() === "connected" ? "Connected" : connection() === "reconnecting" ? "Reconnecting" : "Offline"}
            </span>
          </PreferenceRow>
          <PreferenceRow label="Browser session">
            <Button id="disconnect" class="button secondary" disabled={view.auth.busy}>
              <Icon name="logout" />
              <span>{view.auth.signout}</span>
            </Button>
          </PreferenceRow>
        </SettingsSection>
      </div>
    </div>
  </section>;
}
