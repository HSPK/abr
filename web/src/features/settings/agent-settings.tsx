import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import { agentSettingsQuery, type Agent, type AgentSettings } from "../../../../src/protocol/agent-settings.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view, type MachineRow, type ModelOption } from "../../app/state.ts";
import { Button, Icon, PreferenceRow } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { commandId } from "../../shared/command-id.ts";
import { MachineTerminal } from "../machines/terminal.tsx";
import { machineError, type MachineTab } from "../machines/types.ts";
import { DefaultModelPicker } from "../sessions/default-model-picker.tsx";

const protocols = {
  copilot: [{ value: "responses", label: "OpenAI Responses" }, { value: "completions", label: "Chat Completions" },
    { value: "anthropic", label: "Anthropic Messages" }],
  codex: [{ value: "responses", label: "OpenAI Responses" }],
  claude: [{ value: "anthropic", label: "Anthropic API key" }, { value: "bearer", label: "Bearer token" }],
};

export type AgentDraft = Pick<AgentSettings, "revision" | "access" | "baseUrl" | "model" | "protocol">;

export function AgentSettingsPanel(props: {
  agent: Agent; machine: MachineRow; actions: ApplicationActions; refreshModel(): void;
  drafts: Map<string, AgentDraft>; models: ModelOption[]; modelsLoading: boolean;
}) {
  const draftId = `${props.machine.id}:${props.agent}`;
  const [target, setTarget] = createSignal<{ machineId: string; agent: Agent }>();
  const [saved, setSaved] = createSignal<AgentSettings>();
  const [model, setModel] = createSignal("");
  const [access, setAccess] = createSignal<"account" | "api">("account");
  const [protocol, setProtocol] = createSignal<AgentSettings["protocol"]>("responses");
  const [url, setUrl] = createSignal("");
  const [remove, setRemove] = createSignal(false);
  const [enteredKey, setEnteredKey] = createSignal(false);
  const [testedModels, setTestedModels] = createSignal<string[]>([]);
  const [testError, setTestError] = createSignal("");
  const [testing, setTesting] = createSignal(false);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [login, setLogin] = createSignal<MachineTab>();
  let key: HTMLInputElement | undefined;
  let controller: AbortController | undefined;
  const current = () => target()?.machineId === props.machine.id && props.machine.connected && view.signedIn;
  const agent = () => props.agent;
  const needsTest = () => agent() !== "copilot" && access() === "api";
  const validModel = () => !needsTest() || testedModels().includes(model());
  const clearKey = () => { if (key) key.value = ""; setEnteredKey(false); };
  function resetTest() {
    setTestedModels([]);
    setTestError("");
  }
  const dirty = () => {
    const original = saved();
    return !!original && (model() !== original.model || access() !== original.access ||
      access() === "api" && (url() !== original.baseUrl || protocol() !== original.protocol || enteredKey() || remove()));
  };
  function endLogin() {
    const tab = login();
    setLogin(undefined);
    if (tab) void props.actions.machineRequest(tab.machineId, { operation: "terminal-close", id: tab.id })
      .catch(() => props.actions.notify("Could not close the sign-in terminal. Check Machines."));
  }
  onCleanup(() => {
    controller?.abort();
    endLogin();
    keepDraft();
    clearKey();
    setTarget(undefined);
  });
  createEffect(on(() => props.machine.connected, connected => {
    if (connected && !saved()) void load();
  }));

  function keepDraft() {
    const original = saved();
    if (!original || busy() || !dirty()) return;
    // Only non-secret edits can follow navigation within this settings page.
    props.drafts.set(draftId, { revision: original.revision, access: access(), model: model(),
      baseUrl: url(), protocol: protocol() });
  }
  function display(value: AgentSettings) {
    clearKey(); resetTest(); setRemove(false); setError("");
    setModel(value.model); setUrl(value.baseUrl); setProtocol(value.protocol); setAccess(value.access);
    setSaved(value);
  }
  async function testApi() {
    const binding = target(), original = saved();
    if (!binding || !original || !current() || busy() || access() !== "api") return;
    resetTest();
    const parsed = agentSettingsQuery.safeParse({ operation: "agent-settings", agent: binding.agent, test: {
      revision: original.revision, protocol: protocol(), baseUrl: url().trim(),
      ...(remove() ? { clearKey: true } : key?.value ? { apiKey: key.value } : {}),
    } });
    if (!parsed.success) { setTestError("Enter an HTTPS or loopback API URL."); return; }
    if (original.hasKey && !remove() && !key?.value && original.baseUrl !== url().trim()) {
      setTestError("Enter a new API key or remove the saved key before changing the endpoint."); return;
    }
    setBusy(true); setTesting(true);
    try {
      const reply = await props.actions.machineRequest(binding.machineId, parsed.data, controller?.signal);
      if (target() !== binding || !current()) return;
      if (reply.operation !== "agent-settings" || reply.agent !== binding.agent || reply.revision !== original.revision ||
          !reply.models?.length) { setTestError("No models available. Check the API settings."); return; }
      setTestedModels(reply.models);
      if (!reply.models.includes(model()) || original.access !== "api" || original.baseUrl !== parsed.data.test?.baseUrl ||
          original.protocol !== protocol()) setModel("");
    } catch (failure) {
      if (target() === binding) setTestError(machineError(failure));
    } finally {
      if (target() === binding) { setBusy(false); setTesting(false); }
    }
  }

  async function load() {
    controller?.abort();
    const signal = (controller = new AbortController()).signal;
    const machineId = props.machine.id, agent = props.agent;
    setTarget({ machineId, agent });
    clearKey();
    setSaved(undefined); setRemove(false); setError(""); setBusy(false);
    try {
      const reply = await props.actions.machineRequest(machineId, { operation: "agent-settings", agent }, signal);
      if (signal.aborted) return;
      if (reply.operation !== "agent-settings" || reply.agent !== agent) { setError("Agent settings unavailable."); return; }
      display(reply);
      const draft = props.drafts.get(draftId);
      props.drafts.delete(draftId);
      if (draft?.revision === reply.revision) {
        setModel(draft.model); setUrl(draft.baseUrl); setProtocol(draft.protocol); setAccess(draft.access);
      }
    } catch (failure) {
      if (!signal.aborted) setError(machineError(failure));
    }
  }
  async function save() {
    const binding = target(), original = saved();
    if (!binding || !original || !current() || busy() || !dirty() || !validModel()) return;
    const api = access() === "api";
    const change = {
      revision: original.revision, model: model().trim(), access: access(), protocol: protocol(),
      baseUrl: api ? url().trim() : "",
      ...(api && remove() ? { clearKey: true } : api && key?.value ? { apiKey: key.value } : {}),
    };
    const parsed = agentSettingsQuery.safeParse({ operation: "agent-settings", agent: binding.agent, change });
    if (!parsed.success) {
      setError(api ? "Enter a model ID and an HTTPS or loopback API URL without credentials or query parameters." : "Enter a valid model ID.");
      return;
    }
    if (api && original.hasKey && original.baseUrl !== change.baseUrl && !parsed.data.change?.apiKey && !remove()) {
      setError("Enter a new key or remove the saved key before changing the endpoint."); return;
    }
    setBusy(true); setError(""); clearKey(); resetTest();
    try {
      const reply = await props.actions.machineRequest(binding.machineId, parsed.data);
      if (target() !== binding) return;
      if (reply.operation !== "agent-settings" || reply.agent !== binding.agent) { setError("Reload to confirm the changes."); return; }
      display({ ...original, ...reply });
      if (binding.agent === "copilot") props.refreshModel();
      if (reply.access === "account" && original.access === "api") await load();
    } catch (failure) {
      if (target() === binding) setError(machineError(failure));
    } finally { if (target() === binding) setBusy(false); }
  }

  async function signIn() {
    const binding = target();
    if (!binding || busy() || !current()) return;
    const id = commandId();
    setBusy(true); setError(""); clearKey();
    try {
      const reply = await props.actions.machineRequest(binding.machineId, {
        operation: "terminal-open", id, loginAgent: binding.agent, cols: 80, rows: 20,
      });
      if (target() !== binding) {
        await props.actions.machineRequest(binding.machineId, { operation: "terminal-close", id }); return;
      }
      if (reply.operation === "terminal-open") setLogin({ id, machineId: binding.machineId, kind: "terminal" });
    } catch (failure) {
      if (target() === binding) setError(machineError(failure));
    } finally { if (target() === binding) setBusy(false); }
  }

  return <div class="agent-settings">
    <Show when={!props.machine.connected}><p role="status" class="field-help">Machine is offline.</p></Show>
    <Show when={login()} keyed fallback={
        <form class="agent-form" autocomplete="off" onSubmit={event => { event.preventDefault(); void save(); }}>
          <Show when={saved()} keyed fallback={<Show when={!error() && props.machine.connected}><p class="field-help" role="status">Checking accounts…</p></Show>}>
            {settings => <>
              <section class="agent-accounts" aria-label="Accounts">
                <div class="agent-account-heading">
                  <h3>Accounts</h3>
                  <Show when={settings.access === "account"}>
                    <Button class="button secondary" type="button" disabled={busy() || !current()} onClick={() => void signIn()}>
                      {settings.signedIn ? "Switch account" : "Sign in"}
                    </Button>
                  </Show>
                </div>
                <Show when={settings.accounts?.length} fallback={
                  <p class="field-help" role="status">{settings.apiAuth ? "Using an API key" :
                    settings.signedIn === true ? "Signed in" : settings.signedIn === false ? "Not signed in" : "Account status unavailable"}</p>
                }>
                  <ul class="agent-account-list" aria-label="Signed-in accounts">
                    <For each={settings.accounts}>{account =>
                      <li class="agent-account">
                        <Icon name="user" />
                        <div class="agent-identity">
                          <span>{account.login}</span>
                          <Show when={account.host}><span class="field-help">{account.host}</span></Show>
                        </div>
                        <Show when={account.active}><span class="agent-current"><Icon name="check" />Current</span></Show>
                      </li>
                    }</For>
                  </ul>
                </Show>
              </section>
              <PreferenceRow label="Connection" for="agent-access">
                <SelectControl id="agent-access" label="Connection" value={access()} disabled={busy()} contentClass="form-select-menu"
                  options={[{ value: "account", label: "Official account" }, { value: "api", label: "Custom API" }]}
                  onChange={value => {
                    clearKey(); resetTest(); setRemove(false); setError("");
                    if (value === "account" && settings.access === "api" && model() === settings.model) setModel("");
                    if (value === "api" && agent() !== "copilot") setModel(settings.access === "api" ? settings.model : "");
                    else if (value === "api" && settings.access === "api" && !model()) setModel(settings.model);
                    setAccess(value === "api" ? "api" : "account");
                  }} />
              </PreferenceRow>
              <Show when={access() === "api"}>
                <Show when={protocols[agent()].length > 1}>
                  <PreferenceRow label="API format" for="agent-protocol">
                    <SelectControl id="agent-protocol" label="API format" value={protocol()} disabled={busy()} contentClass="form-select-menu"
                      options={protocols[agent()]} onChange={value => { resetTest(); if (value) setProtocol(value as AgentSettings["protocol"]); }} />
                  </PreferenceRow>
                </Show>
                <PreferenceRow label="Base URL" for="agent-url">
                  <input id="agent-url" type="url" value={url()} placeholder={agent() === "claude" ? "https://example.com" : "https://example.com/v1"}
                    onInput={e => { resetTest(); setUrl(e.currentTarget.value); }} spellcheck={false} disabled={busy()} required />
                </PreferenceRow>
                <PreferenceRow label="API key" for="agent-key">
                  <input id="agent-key" type="password" ref={key} disabled={remove() || busy()} spellcheck={false}
                    onInput={event => { resetTest(); setEnteredKey(!!event.currentTarget.value); }}
                    placeholder={settings.hasKey && !remove() ? "Saved · leave blank to keep" : "Optional for local providers"} />
                </PreferenceRow>
                <Show when={settings.hasKey}><PreferenceRow label="Remove saved key" for="agent-remove-key">
                  <input id="agent-remove-key" type="checkbox" role="switch" checked={remove()} disabled={busy()}
                    onChange={event => { clearKey(); resetTest(); setRemove(event.currentTarget.checked); }} />
                </PreferenceRow></Show>
              </Show>
              <Show when={settings.access === "api" && access() === "account"}>
                <p class="field-help">Saving removes the custom endpoint and saved key.</p>
              </Show>
              <PreferenceRow label="Default model" for="agent-model" description={<p class="field-help">CLI and new sessions</p>}>
                <Show when={needsTest()} fallback={<div class="agent-model-field">
                  <input type="text" id="agent-model" placeholder="CLI default" value={model()} spellcheck={false}
                    required={access() === "api"} disabled={busy()} onInput={e => setModel(e.currentTarget.value)} />
                  <Show when={agent() === "copilot" && access() === "account"}>
                    <DefaultModelPicker machineId={props.machine.id} models={props.models} loading={props.modelsLoading}
                      disabled={busy() || !current()} model={model()} apply={id => setModel(id ?? "")} />
                  </Show>
                </div>}>
                  <Button class="button secondary" type="button" disabled={!url().trim() || busy() || !current()}
                    onClick={() => void testApi()}>{testing() ? "Testing…" : "Test API"}</Button>
                  <SelectControl id="agent-model" label="Default model" value={model() || undefined}
                    placeholder={testedModels().length ? "Choose a model" : model() || "Test API first"}
                    contentClass="form-select-menu" disabled={busy() || !testedModels().length} required
                    options={testedModels().map(value => ({ value, label: value }))} onChange={value => setModel(value ?? "")} />
                </Show>
                <Show when={testError()}>{message => <span class="field-help" role="alert">{message()}</span>}</Show>
              </PreferenceRow>
            </>}
          </Show>
          <Show when={error()}><p role="alert" class="field-help">{error()}</p>
            <Button class="button secondary" type="button" disabled={!current() || busy()} onClick={() => void load()}>Reload</Button>
          </Show>
          <Show when={(dirty() || busy() && !testing()) && saved()}>{value => <div class="agent-actions">
            <Button type="button" class="button secondary" disabled={!dirty() || busy()} onClick={() => display(value())}>Cancel</Button>
            <Button type="submit" class="button primary" disabled={!dirty() || !current() || busy() || !validModel() || access() === "api" && !model().trim()}>Save</Button>
          </div>}</Show>
        </form>
    }>{tab => <div class="agent-login">
        <MachineTerminal tab={tab} existing active={view.page === "settings"} online={current()} actions={props.actions}
          settings={{ fontSize: 14, directory: "", showHidden: false }} />
        <div class="agent-actions"><Button class="button secondary" onClick={() => { keepDraft(); endLogin(); void load(); }}>Back to settings</Button></div>
    </div>}</Show>
  </div>;
}
