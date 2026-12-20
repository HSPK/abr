import { Show, createEffect, createSignal, createUniqueId, onCleanup } from "solid-js";
import { Button, LoadingPlaceholder } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { tmuxTargetSchema, type TmuxTarget, type SessionLaunchSettings, type SessionLauncherKind } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { machineError, type MachineActions } from "../machines/types.ts";
import { RequestFailure } from "../../shared/request.ts";
import "./launch-settings.css";

export function TmuxTargetFields(props: { value: TmuxTarget; change(value: TmuxTarget): void; disabled?: boolean }) {
  const id = createUniqueId();
  const shared = () => { const value = props.value; return value.mode === "shared" ? value : undefined; };
  return <div class="tmux-target-fields new-session-grid">
    <div class="new-session-field new-session-wide">
      <label for={`${id}-mode`}>tmux target</label>
      <SelectControl id={`${id}-mode`} label="tmux target" value={props.value.mode} disabled={props.disabled}
        options={[{ value: "isolated", label: "New isolated session" }, { value: "shared", label: "Shared tmux session" }]}
        onChange={value => props.change(value === "shared" ? { mode: "shared", socket: "default", session: "abr" } : { mode: "isolated" })} />
    </div>
    <Show when={shared()}>{target => <>
      <div class="new-session-field">
        <label for={`${id}-socket`}>Socket name</label>
        <input id={`${id}-socket`} value={target().socket} maxlength={64} disabled={props.disabled} spellcheck={false}
          onInput={event => props.change({ ...target(), socket: event.currentTarget.value })} />
      </div>
      <div class="new-session-field">
        <label for={`${id}-session`}>Target session</label>
        <input id={`${id}-session`} value={target().session} maxlength={64} disabled={props.disabled} spellcheck={false}
          onInput={event => props.change({ ...target(), session: event.currentTarget.value })} />
      </div>
    </>}</Show>
  </div>;
}

export function SessionLaunchSettingsPanel(props: { machineId: string; active: boolean; online: boolean; actions: MachineActions }) {
  const launcherId = createUniqueId();
  const [settings, setSettings] = createSignal<SessionLaunchSettings>();
  const [launcher, setLauncher] = createSignal<SessionLauncherKind>("tmux");
  const [target, setTarget] = createSignal<TmuxTarget>({ mode: "isolated" });
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  let version = 0, controller: AbortController | undefined;
  async function load() {
    const token = ++version, id = props.machineId;
    controller?.abort(); controller = new AbortController();
    setSettings(undefined); setLoading(true); setError("");
    try {
      const reply = await props.actions.machineRequest(id, { operation: "session-capabilities" }, controller.signal);
      if (token !== version) return;
      if (reply.operation !== "session-capabilities" || !reply.background || !reply.settings) {
        setError("Update the daemon for background session settings."); return;
      }
      setSettings(reply.settings); setTarget(reply.settings.tmux); setLauncher(reply.settings.defaultLauncher ?? "tmux");
    } catch (failure) { if (token === version && !controller.signal.aborted) setError(machineError(failure)); }
    finally { if (token === version) setLoading(false); }
  }
  createEffect(() => {
    props.machineId;
    if (props.active && props.online) void load();
    else {
      version++; controller?.abort(); setLoading(false); setSaving(false);
      if (!props.online) { setSettings(undefined); setError(""); }
    }
  });
  onCleanup(() => { version++; controller?.abort(); });
  async function save() {
    const current = settings(), parsed = tmuxTargetSchema.safeParse(target());
    if (!current || saving() || !props.online) return;
    if (!parsed.success) { setError("Use 1–64 letters, digits, hyphens or underscores; start with a letter or digit."); return; }
    const token = version;
    setSaving(true); setError("");
    try {
      const reply = await props.actions.machineRequest(props.machineId, {
        operation: "session-launch-settings", settings: { revision: current.revision, tmux: parsed.data,
          ...(current.defaultLauncher === undefined ? {} : { defaultLauncher: launcher() }) },
      }, controller?.signal);
      if (token !== version || reply.operation !== "session-launch-settings") return;
      setSettings(reply.settings); setTarget(reply.settings.tmux); setLauncher(reply.settings.defaultLauncher ?? "tmux");
    } catch (failure) {
      if (token === version) setError(`${machineError(failure)}${failure instanceof RequestFailure && failure.kind === "http" && failure.status === 409
        ? " Reload the latest settings before saving again." : ""}`);
    }
    finally { if (token === version) setSaving(false); }
  }
  return <div class="session-launch-settings">
    <Show when={settings()} fallback={
      <Show when={loading()} fallback={<p class="field-help">{error() || "Machine is offline."}</p>}>
        <LoadingPlaceholder variant="inline" label="Loading launch settings" />
      </Show>
    }>
      <div class="new-session-field">
        <label for={launcherId}>Default launcher</label>
        <SelectControl id={launcherId} label="Default launcher" value={launcher()} disabled={saving() || !props.online || settings()?.defaultLauncher === undefined}
          options={[{ value: "tmux", label: "tmux" }, { value: "herdr", label: "Herdr" }]}
          onChange={value => { if (value === "tmux" || value === "herdr") setLauncher(value); }} />
        <Show when={settings()?.defaultLauncher === undefined}><p class="field-help">Update this machine's daemon to save a default launcher.</p></Show>
      </div>
      <TmuxTargetFields value={target()} change={setTarget} disabled={saving() || !props.online} />
      <Show when={error()}><p class="field-help" role="alert">{error()}</p></Show>
      <Show when={error()}><Button class="button text-button" disabled={saving() || !props.online} onClick={() => void load()}>Reload launch settings</Button></Show>
      <Button class="button secondary" disabled={saving() || !props.online ||
        (settings()?.defaultLauncher ?? "tmux") === launcher() && JSON.stringify(settings()?.tmux) === JSON.stringify(target())}
        onClick={() => void save()}>{saving() ? "Saving…" : "Save launch settings"}</Button>
    </Show>
    <Show when={!loading() && !settings() && props.online}>
      <Button class="button text-button" onClick={() => void load()}>Reload launch settings</Button>
    </Show>
  </div>;
}
