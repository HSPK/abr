import { For, Show, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup } from "solid-js";
import { Button, Icon, PreferenceRow } from "../../components/index.ts";
import { PickerPopover, SelectControl } from "../../components/select-control.tsx";
import { launchEffortSchema, launchModelSchema, tmuxTargetSchema, type TmuxTarget, type SessionLaunchSettings, type SessionLauncherKind } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { machineError, type MachineActions } from "../machines/types.ts";
import { RequestFailure } from "../../shared/request.ts";
import { BoundedCache, estimatedBytes } from "../timeline/state.ts";
import { view, type ModelOption } from "../../app/state.ts";
import { ModelChoices } from "../composer/details.tsx";
import { rememberLaunchModel } from "./conversation-drafts.ts";
import "./launch-settings.css";

function LaunchChoice<T extends string>(props: {
  label: string; value: T | undefined; options: { value: T; label: string; name?: string }[]; disabled?: boolean; change(value: T): void;
}) {
  const id = createUniqueId();
  return <div class="new-session-field">
    <span id={id}>{props.label}</span>
    <div class="launch-choices" role="radiogroup" aria-labelledby={id}>
      <For each={props.options}>{option => <label>
        <input type="radio" name={id} aria-label={option.name} value={option.value} checked={props.value === option.value}
          disabled={props.disabled} onChange={() => props.change(option.value)} />
        <span>{option.label}</span>
      </label>}</For>
    </div>
  </div>;
}

export function TmuxTargetFields(props: {
  value: TmuxTarget; change(value: TmuxTarget): void; disabled?: boolean; inline?: boolean;
  defaultSession?: string; customSession?(custom: boolean): void;
}) {
  const id = createUniqueId();
  const shared = () => { const value = props.value; return value.mode === "shared" ? value : undefined; };
  const changeMode = (value: string | undefined) => {
    props.customSession?.(false);
    props.change(value === "shared"
      ? { mode: "shared", socket: "default", session: props.defaultSession ?? "abr" } : { mode: "isolated" });
  };
  return <div class="tmux-target-fields new-session-grid">
    <Show when={props.inline} fallback={
      <div class="new-session-field new-session-wide">
        <label for={`${id}-mode`}>tmux target</label>
        <SelectControl id={`${id}-mode`} label="tmux target" value={props.value.mode} disabled={props.disabled}
          options={[{ value: "isolated", label: "New isolated session" }, { value: "shared", label: "Shared tmux session" }]}
          onChange={changeMode} />
      </div>
    }>
      <LaunchChoice label="tmux target" value={props.value.mode} disabled={props.disabled} change={changeMode}
        options={[{ value: "isolated", label: "Isolated", name: "New isolated session" }, { value: "shared", label: "Shared", name: "Shared tmux session" }]} />
    </Show>
    <Show when={shared()}>{target => <>
      <div class="new-session-field">
        <label for={`${id}-socket`}>Socket name</label>
        <input id={`${id}-socket`} value={target().socket} maxlength={64} disabled={props.disabled} spellcheck={false}
          onInput={event => props.change({ ...target(), socket: event.currentTarget.value })} />
      </div>
      <div class="new-session-field">
        <label for={`${id}-session`}>Target session</label>
        <input id={`${id}-session`} value={target().session} maxlength={64} disabled={props.disabled} spellcheck={false}
          onInput={event => { props.customSession?.(true); props.change({ ...target(), session: event.currentTarget.value }); }} />
      </div>
    </>}</Show>
  </div>;
}

export function SessionLaunchSettingsPanel(props: {
  machineId: string; active: boolean; online: boolean; actions: MachineActions; launcherOnly?: boolean;
  models?: ModelOption[]; modelsLoading?: boolean; modelHint?: string;
}) {
  const [settings, setSettings] = createSignal<SessionLaunchSettings>();
  const [launcher, setLauncher] = createSignal<SessionLauncherKind>("tmux");
  const [target, setTarget] = createSignal<TmuxTarget>({ mode: "isolated" });
  const [model, setModel] = createSignal<Pick<SessionLaunchSettings, "defaultModel" | "defaultReasoningEffort" | "defaultContextTier">>({});
  const [modelOpen, setModelOpen] = createSignal(false);
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [conflict, setConflict] = createSignal(false);
  const activeId = createMemo(() => props.active && props.online ? props.machineId : undefined);
  const writes = new Map<string, Promise<void>>();
  const confirmed = new BoundedCache<string, SessionLaunchSettings>(24, { maxWeight: 32 * 1024, weigh: estimatedBytes });
  let queue: { next?: SessionLaunchSettings } = {};
  let version = 0, controller: AbortController | undefined, timer: number | undefined;
  function cancelTimer() {
    clearTimeout(timer);
    timer = undefined;
  }
  function display(value: SessionLaunchSettings | undefined) {
    setSettings(value);
    if (value) {
      setTarget(value.tmux); setLauncher(value.defaultLauncher ?? "tmux");
      const { defaultModel, defaultReasoningEffort, defaultContextTier } = value;
      setModel({ defaultModel, defaultReasoningEffort, defaultContextTier });
    } else setModel({});
  }
  async function load(id: string | undefined) {
    const token = ++version;
    cancelTimer();
    controller?.abort();
    setModelOpen(false);
    queue = {};
    display(id ? confirmed.get(id) : undefined);
    setSaving(false); setConflict(false); setError(""); setLoading(Boolean(id));
    if (!id) return;
    controller = new AbortController();
    try {
      if (writes.has(id)) {
        await writes.get(id);
        if (token === version) display(confirmed.get(id));
      }
      if (token !== version) return;
      const reply = await props.actions.machineRequest(id, { operation: "session-capabilities" }, controller.signal);
      if (token !== version) return;
      if (reply.operation !== "session-capabilities" || !reply.background || !reply.settings) {
        confirmed.delete(id);
        setSettings(undefined);
        setError("Update the daemon for background session settings."); return;
      }
      confirmed.set(id, reply.settings);
      rememberLaunchModel(id, reply.settings, props.models);
      display(reply.settings);
    } catch (failure) { if (token === version && !controller.signal.aborted) setError(machineError(failure)); }
    finally { if (token === version) setLoading(false); }
  }
  createEffect(on(activeId, id => void load(id)));
  createEffect(() => {
    if (!view.signedIn) { confirmed.clear(); writes.clear(); }
  });
  onCleanup(() => {
    version++; controller?.abort(); cancelTimer(); writes.clear();
  });
  function save() {
    cancelTimer();
    const id = activeId(), current = settings();
    if (!id || !current || conflict()) return;
    const parsed = tmuxTargetSchema.safeParse(target());
    queue.next = undefined;
    if (!parsed.success) { setError("Use 1–64 letters, digits, hyphens or underscores; start with a letter or digit."); return; }
    setError("");
    queue.next = { revision: current.revision, tmux: parsed.data,
      ...(current.defaultLauncher === undefined ? {} : { defaultLauncher: launcher() }),
      ...(current.defaultModel === undefined ? {} : model()) };
    if (saving()) return;
    const token = version;
    setSaving(true);
    writes.set(id, flush(id, current, queue, token).finally(() => {
      writes.delete(id);
      if (version === token) setSaving(false);
    }));
  }
  // Each machine keeps its own pending edits and advances only on a confirmed revision.
  async function flush(id: string, current: SessionLaunchSettings, pending: typeof queue, token: number) {
    try {
      while (pending.next) {
        const next = pending.next;
        pending.next = undefined;
        if (current.defaultLauncher === next.defaultLauncher && current.defaultModel === next.defaultModel &&
            current.defaultReasoningEffort === next.defaultReasoningEffort && current.defaultContextTier === next.defaultContextTier &&
            JSON.stringify(current.tmux) === JSON.stringify(next.tmux)) break;
        const reply = await props.actions.machineRequest(id, {
          operation: "session-launch-settings", settings: { ...next, revision: current.revision },
        });
        if (reply.operation !== "session-launch-settings") throw new Error("Launch settings not confirmed.");
        if (!writes.has(id)) return;
        current = reply.settings;
        confirmed.set(id, current);
        rememberLaunchModel(id, current, activeId() === id ? props.models : undefined);
        if (token === version) setSettings(current);
      }
    } catch (failure) {
      if (!writes.has(id)) return;
      confirmed.delete(id);
      if (token !== version) { props.actions.notify(`Launch settings for ${id} were not saved.`); return; }
      cancelTimer();
      setConflict(failure instanceof RequestFailure && failure.kind === "http" && failure.status === 409);
      const message = conflict() ? "Launch settings changed elsewhere. Reload before editing." : `Not saved. ${machineError(failure)}`;
      setError(message);
      props.actions.notify(message);
    }
  }
  function changeTarget(value: TmuxTarget) {
    const changedMode = value.mode !== target().mode;
    setTarget(value);
    cancelTimer();
    if (changedMode) save();
    else timer = window.setTimeout(save, 450);
  }
  const modelId = () => model().defaultModel ?? "__default";
  const canEditModel = () => props.online && !loading() && !conflict() && settings()?.defaultModel !== undefined;
  const hasModelOptions = () => settings()?.defaultContextTier !== undefined && settings()?.defaultReasoningEffort !== undefined;
  const modelOptions = createMemo((): ModelOption[] => {
    const available = new Map<string, ModelOption>([["__default", { id: "__default", name: "Copilot default" }], ["auto", { id: "auto", name: "Auto" }]]);
    for (const row of props.models ?? []) {
      if (row.id !== "auto" && launchModelSchema.safeParse(row.id).success) available.set(row.id, hasModelOptions() ? {
        ...row, supportedReasoningEfforts: row.supportedReasoningEfforts?.filter(level => launchEffortSchema.safeParse(level).success),
      } : { id: row.id, name: row.name });
    }
    const current = modelId();
    if (!available.has(current)) {
      const { defaultReasoningEffort: effort, defaultContextTier: tier } = model();
      available.set(current, { id: current, name: current,
        supportedReasoningEfforts: effort ? [effort] : undefined, contextTiers: tier ? [{ id: tier }] : undefined });
    }
    return [...available.values()];
  });
  createEffect(() => { if (!canEditModel()) setModelOpen(false); });
  const catalog = {
    get binding() { return props.machineId; },
    get rows() { return modelOptions(); },
    get loading() { return !!props.modelsLoading; },
    get loaded() { return !props.modelsLoading; },
    supported: true, online: true, error: "", truncated: false,
  };
  const launcherOptions = [{ value: "tmux" as const, label: "tmux" }, { value: "herdr" as const, label: "Herdr" }];
  const launcherDisabled = () => loading() || conflict() || settings()?.defaultLauncher === undefined;
  function changeLauncher(value: string | undefined) {
    if (value !== "herdr" && value !== "tmux") return;
    if (value === "herdr" && !tmuxTargetSchema.safeParse(target()).success) setTarget(settings()!.tmux);
    setLauncher(value); save();
  }
  return <div class="session-launch-settings" aria-busy={saving() || loading()}
    onFocusOut={event => { if (event.target instanceof HTMLInputElement && event.target.type === "text" && timer !== undefined) save(); }}
    onKeyDown={event => {
      if (event.target instanceof HTMLInputElement && event.target.type === "text" && event.key === "Enter" && !event.isComposing) event.target.blur();
    }}>
    <Show when={props.online || props.models}>
      <Show when={props.launcherOnly} fallback={
        <LaunchChoice<SessionLauncherKind> label="Default launcher" value={settings() && launcher()}
          disabled={launcherDisabled()} options={launcherOptions} change={changeLauncher} />
      }>
        <PreferenceRow label="Default launcher" for="settings-launcher">
          <SelectControl id="settings-launcher" label="Default launcher" options={launcherOptions}
            value={settings()?.defaultLauncher === undefined ? undefined : launcher()} disabled={launcherDisabled()}
            placeholder={loading() ? "Loading..." : "Unavailable"} contentClass="form-select-menu" onChange={changeLauncher} />
        </PreferenceRow>
      </Show>
      <Show when={settings() && settings()?.defaultLauncher === undefined}><p class="field-help">Update this machine's daemon to save a default launcher.</p></Show>
      <Show when={props.models}>
        <PreferenceRow label="Default model" for="settings-launch-model">
          <div class="select-control">
            <PickerPopover id="settings-launch-model" label="Default model" class="select-control-trigger"
              contentLabel="Default model selection" contentClass="composer-popover model-popover" arrowClass="composer-popover-arrow"
              open={modelOpen()} onOpenChange={setModelOpen} placement="bottom-end" disabled={!canEditModel()}
              trigger={<><span>{settings()?.defaultModel !== undefined ? modelOptions().find(row => row.id === modelId())?.name
                : loading() ? "Loading..." : "Unavailable"}</span><Icon name="chevron" /></>}>
              {close => <div class="model-picker"><ModelChoices catalog={catalog} active enabled={canEditModel()}
                saved={{ id: modelId(), effort: model().defaultReasoningEffort, tier: model().defaultContextTier ?? undefined }}
                apply={(id, effort, tier) => {
                  const parsed = launchEffortSchema.safeParse(effort);
                  setModel({ defaultModel: id === "__default" ? null : id, ...(hasModelOptions() ? {
                    defaultReasoningEffort: parsed.success ? parsed.data : null, defaultContextTier: tier ?? null,
                  } : {}) });
                  close();
                  save();
                }} /></div>}
            </PickerPopover>
          </div>
        </PreferenceRow>
        <Show when={settings() && !hasModelOptions()}
          fallback={<Show when={settings() && props.modelHint}><p class="field-help">{props.modelHint}</p></Show>}>
          <p class="field-help">{canEditModel() ? "Update this machine's daemon to save default effort and context length."
            : "Update this machine's daemon to save a default model."}</p>
        </Show>
      </Show>
      <Show when={!props.online}><p class="field-help">Machine is offline.</p></Show>
      <Show when={!props.launcherOnly && settings() && launcher() === "tmux"}>
        <TmuxTargetFields inline value={target()} change={changeTarget} disabled={loading() || conflict()} />
      </Show>
      <Show when={error()}><p class="field-help" role="alert">{error()}</p></Show>
    </Show>
    <Show when={error() && props.online}>
      <Button class="button text-button" disabled={saving()} onClick={() => void load(activeId())}>Reload launch settings</Button>
    </Show>
  </div>;
}
