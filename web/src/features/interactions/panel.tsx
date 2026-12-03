import { For, Show, createEffect, createMemo, createSignal, createUniqueId, on, type JSX } from "solid-js";
import type { InteractionField, InteractionResponse, PendingInteraction } from "../../../../src/protocol/interaction-protocol.ts";
import { Button, Icon } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { interactionKey, interactionLocked, interactionView as defaultInteractionView, type InteractionView } from "./controller.ts";
import "./panel.css";

type Value = string | boolean | string[] | undefined;
interface Draft { choice: string; text: string; values: Record<string, Value>; errors: Record<string, string> }
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
export interface InteractionPanelProps {
  view?: InteractionView;
  compact?: boolean;
  headingActions?: JSX.Element;
  onVisibilityChange?: (visible: boolean) => void;
  respond: (request: PendingInteraction, response: InteractionResponse) => Promise<void>;
  refresh: () => Promise<void>;
}
const defaultDraft = (request: PendingInteraction): Draft => ({
  choice: "", text: "", errors: {},
  values: Object.fromEntries((request.fields ?? []).map(field => [
    field.name,
    field.default === undefined ? undefined :
      typeof field.default === "number" ? String(field.default) :
        Array.isArray(field.default) ? [...field.default] : field.default,
  ])),
});
function shortOptions(labels: readonly string[]) {
  const widths = labels.map(label => [...label].reduce((width, character) => width + (character.codePointAt(0)! > 255 ? 2 : 1), 0));
  return labels.length > 0 && labels.length <= 5 && widths.every(width => width <= 24) && widths.reduce((sum, width) => sum + width, 0) <= 80;
}

function unsupported(request: PendingInteraction) {
  if (request.kind === "question" && !request.allowFreeform && !request.choices?.length) return true;
  if (request.kind !== "form") return false;
  const fields = request.fields;
  return !fields || new Set(fields.map(field => field.name)).size !== fields.length ||
    fields.some(field => !["string", "number", "integer", "boolean", "select", "multiselect"].includes(field.type) ||
      ((field.type === "select" || field.type === "multiselect") &&
        (!field.options?.length || new Set(field.options.map(option => option.value)).size !== field.options.length)));
}
function requestNotice(request: PendingInteraction) {
  if (request.truncated) return "Incomplete request. Review in Copilot.";
  if (request.redacted) return "Redacted request. Review in Copilot.";
  if (!request.canRespond || unsupported(request)) return "Continue in Copilot.";
  return "";
}

function fieldValue(field: InteractionField, value: Value, allowFreeform = false): { value?: string | number | boolean | string[]; error?: string } {
  const missing = value === undefined || (field.type !== "boolean" &&
    ((value === "" && field.type !== "select") || (Array.isArray(value) && value.length === 0)));
  if (missing) return field.required ? { error: "This field is required." } : {};
  if (field.type === "boolean") {
    return typeof value === "boolean" ? { value } : { error: "Choose Yes or No." };
  }
  if (field.type === "number" || field.type === "integer") {
    if (typeof value !== "string" || !value.trim()) return { error: "Enter a number." };
    // Reject partial numbers and JavaScript-only syntaxes instead of silently coercing them.
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())) return { error: "Enter a valid number." };
    const number = Number(value);
    if (!Number.isFinite(number)) return { error: "Enter a finite number." };
    if (field.type === "integer" && !Number.isSafeInteger(number)) return { error: "Enter a whole number within the safe integer range." };
    if (field.minimum !== undefined && number < field.minimum) return { error: `Enter ${field.minimum} or greater.` };
    if (field.maximum !== undefined && number > field.maximum) return { error: `Enter ${field.maximum} or less.` };
    return { value: number };
  }
  if (field.type === "multiselect") {
    if (!Array.isArray(value) || value.length > 64 || new Set(value).size !== value.length ||
        value.some(item => item.length > 512) ||
        value.filter(item => !field.options?.some(option => option.value === item)).length > (allowFreeform ? 1 : 0)) {
      return { error: allowFreeform ? "Choose options and at most one custom value." : "Choose from the listed options." };
    }
    return { value };
  }
  if (typeof value !== "string") return { error: "Enter a text value." };
  if (field.type === "string" && field.required && !value.trim()) return { error: "This field is required." };
  if (field.type === "select" && !field.options?.some(option => option.value === value)) {
    if (!allowFreeform) return { error: "Choose a listed option." };
    if (!value.trim()) return field.required ? { error: "This field is required." } : {};
  }
  if (value.length < (field.minLength ?? 0)) return { error: `Enter at least ${field.minLength} characters.` };
  const maximum = Math.min(field.maxLength ?? 8192, 8192);
  if (value.length > maximum) return { error: `Enter no more than ${maximum} characters.` };
  return { value };
}

export function InteractionPanel(props: InteractionPanelProps) {
  const interactionView = props.view ?? defaultInteractionView;
  const actionIcon = (name: string) => props.compact ? <Icon name={name} /> : null;
  const id = createUniqueId();
  const [active, setActive] = createSignal("");
  const [drafts, setDrafts] = createSignal<Record<string, Draft>>({});
  const [refreshError, setRefreshError] = createSignal("");
  const requests = createMemo(() => interactionView.requests.filter(request =>
    interactionView.deliveries[interactionKey(request)]?.status !== "completed"));
  let resetKey = interactionView.resetKey;
  createEffect(() => {
    const reset = interactionView.resetKey;
    const pending = requests();
    const changed = reset !== resetKey;
    resetKey = reset;
    if (changed) { setActive(""); setRefreshError(""); }
    setDrafts(previous => Object.fromEntries(pending.map(request => {
      const key = interactionKey(request);
      return [key, changed ? defaultDraft(request) : previous[key] ?? defaultDraft(request)];
    })));
    setActive(previous => pending.some(request => interactionKey(request) === previous) ? previous :
      pending[0] ? interactionKey(pending[0]) : "");
  });
  const selected = createMemo(() => requests().find(request => interactionKey(request) === active()));
  const draft = () => drafts()[active()] ?? { choice: "", text: "", values: {}, errors: {} };
  const patch = (change: Partial<Draft>) => setDrafts(previous => ({
    ...previous, [active()]: { ...draft(), ...change },
  }));
  const visible = () => Boolean(interactionView.sessionId &&
    (requests().length || interactionView.waiting && (!interactionView.supported || interactionView.error || refreshError())));
  createEffect(() => props.onVisibilityChange?.(visible()));
  const disabled = (request: PendingInteraction) => !interactionView.enabled || !interactionView.authoritative ||
    !request.canRespond || interactionLocked(request, interactionView) || unsupported(request);
  const feedback = () => {
    const request = selected();
    return request ? interactionView.deliveries[interactionKey(request)] : undefined;
  };
  const submitting = () => feedback()?.status === "sending" || feedback()?.status === "queued";
  const send = async (request: PendingInteraction, response: InteractionResponse) => {
    if (disabled(request)) return;
    const key = interactionKey(request), reset = interactionView.resetKey;
    patch({ errors: {} });
    try { await props.respond(request, response); }
    catch {
      if (reset !== interactionView.resetKey || !interactionView.requests.some(item => interactionKey(item) === key)) return;
      setDrafts(previous => ({
        ...previous, [key]: { ...(previous[key] ?? defaultDraft(request)), errors: { _request: "The response could not be confirmed. Refresh or continue in the local terminal." } },
      }));
    }
  };
  const submit = (request: PendingInteraction) => {
    if (disabled(request) || request.truncated) return;
    const current = draft();
    if (request.kind === "question") {
      const freeform = request.allowFreeform && (!request.choices?.length || current.choice === "other");
      const answer = freeform ? current.text : request.choices?.[Number(current.choice.slice(7))];
      if ((!freeform && !current.choice.startsWith("choice:")) || !answer?.trim()) {
        patch({ errors: { _answer: "Choose an answer or enter a response." } }); return;
      }
      if (answer.length > 8192) { patch({ errors: { _answer: "Enter no more than 8,192 characters." } }); return; }
      void send(request, { action: "answer", answer, wasFreeform: Boolean(freeform) });
      return;
    }
    const values: Record<string, string | number | boolean | string[]> = Object.create(null);
    const errors: Record<string, string> = Object.create(null);
    for (const field of request.fields ?? []) {
      const result = fieldValue(field, own(current.values, field.name), request.allowFreeform);
      if (result.error) errors[field.name] = result.error;
      else if (result.value !== undefined) values[field.name] = result.value;
    }
    if (Object.keys(errors).length) { patch({ errors }); return; }
    if (JSON.stringify(values).length > 32000) {
      patch({ errors: { _request: "These answers are too large to send together. Shorten them or continue in the local terminal." } }); return;
    }
    void send(request, { action: "submit", values });
  };
  const refresh = async () => {
    const reset = interactionView.resetKey;
    setRefreshError("");
    try { await props.refresh(); }
    catch { if (reset === interactionView.resetKey) setRefreshError("Requests could not be refreshed. Use the local terminal if needed."); }
  };

  return <Show when={visible()}>
    <section class="interaction-panel" aria-labelledby={`${id}-heading`} data-testid="interaction-panel"
      aria-busy={submitting()}>
      <header class="interaction-heading">
        <h2 id={`${id}-heading`}>{selected()?.title || "Information requested"}</h2>
        {props.headingActions}
        <Show when={interactionView.error || refreshError()}>
            <Button type="button" class="button compact" disabled={!interactionView.enabled || interactionView.loading}
              aria-label="Retry pending requests" onClick={() => void refresh()}>{actionIcon("refresh")}Retry</Button>
        </Show>
      </header>
      <Show when={requests().length > 1}>
        <nav class="interaction-picker" aria-label="Pending requests">
          <For each={requests()}>{request =>
            <Button type="button" class="button compact" aria-pressed={active() === interactionKey(request)}
              onClick={() => setActive(interactionKey(request))}>{actionIcon("messages")}<span>{request.title}</span></Button>
          }</For>
        </nav>
      </Show>
      <div class="interaction-body" tabIndex={0} role="region" aria-label="Pending input details">
        <Show when={interactionView.error || refreshError()}>
          <p class="interaction-note interaction-warning" role="alert">{interactionView.error || refreshError()} Responses are paused until a successful refresh.</p>
        </Show>
        <Show when={interactionView.requests.length && !interactionView.enabled}>
          <p class="interaction-note">Responses are paused. Confirm this session is connected and ready, or continue in the local Copilot terminal.</p>
        </Show>
        <Show when={selected()} fallback={<p class="interaction-note" role="status">
          {!interactionView.supported ? "This session needs input in the local Copilot terminal. Web responses are not supported." :
            !interactionView.enabled ? "Pending requests are unavailable until this session is connected and confirmed. Continue in the local Copilot terminal if needed." :
              interactionView.error ? "Pending requests are unavailable. Refresh or continue in the local Copilot terminal." :
                  "No Web request is available. If Copilot is waiting, continue in the local terminal or refresh."}
        </p>}>{request => <article data-request-id={request().requestId} data-request-kind={request().kind}
          aria-busy={submitting()}>
          <Show when={request().agentId}><p class="interaction-note">Agent: {request().agentId}</p></Show>
          <Show when={request().message}><p class="interaction-message">{request().message}</p></Show>
          <Show when={request().details}><pre class="interaction-details">{request().details}</pre></Show>
          <Show when={requestNotice(request())}>
            <p class="interaction-note interaction-warning" title={request().localReason}>{requestNotice(request())}</p>
          </Show>
          <Show when={request().kind === "permission" || request().canRespond && !unsupported(request())}>
            <Show when={request().kind === "permission"} fallback={
              <form noValidate onSubmit={event => { event.preventDefault(); submit(request()); }}>
                <Show when={request().kind === "question"} fallback={
                  <div class="interaction-fields"><For each={request().fields}>{(field, index) =>
                    <InteractionFieldInput field={field} id={`${id}-field-${index()}`} requestKey={active()} value={own(draft().values, field.name)}
                      error={own(draft().errors, field.name)} disabled={disabled(request()) || Boolean(request().truncated)}
                      allowFreeform={Boolean(request().allowFreeform)} compact={props.compact}
                      onChange={value => patch({ values: { ...draft().values, [field.name]: value }, errors: {} })} />
                  }</For></div>
                }>
                  <fieldset class="interaction-field" disabled={disabled(request()) || Boolean(request().truncated)}>
                    <legend>Your answer</legend>
                    <div classList={{ "interaction-options-inline": shortOptions(request().choices ?? []) }}>
                    <For each={request().choices}>{(choice, index) =>
                      <label class="interaction-choice"><input type="radio" name={`${id}-answer`} value={`choice:${index()}`}
                        checked={draft().choice === `choice:${index()}`} aria-describedby={draft().errors._answer ? `${id}-answer-error` : undefined}
                        onChange={() => patch({ choice: `choice:${index()}`, errors: {} })} /><span>{choice}</span></label>
                    }</For>
                    <Show when={request().allowFreeform && request().choices?.length}>
                      <label class="interaction-choice"><input type="radio" name={`${id}-answer`} value="other"
                        checked={draft().choice === "other"} onChange={() => patch({ choice: "other", errors: {} })} /><span>Other — write your own answer</span></label>
                    </Show>
                    </div>
                    <Show when={request().allowFreeform && (!request().choices?.length || draft().choice === "other")}>
                      <label for={`${id}-answer-text`}>Your response</label>
                      <textarea id={`${id}-answer-text`} value={draft().text} maxLength={8192}
                        aria-invalid={Boolean(draft().errors._answer)} aria-describedby={draft().errors._answer ? `${id}-answer-error` : undefined}
                        onInput={event => patch({ text: event.currentTarget.value, errors: {} })} />
                    </Show>
                    <Show when={draft().errors._answer}><p id={`${id}-answer-error`} class="interaction-feedback interaction-warning" role="alert">{draft().errors._answer}</p></Show>
                  </fieldset>
                </Show>
                <div class="interaction-actions">
                  <Button type="submit" class="button secondary compact" aria-label={submitting() ? undefined : "Send response"}
                    disabled={disabled(request()) || Boolean(request().truncated)}>{actionIcon("arrow")}{submitting() ? "Submitting…" : "Send"}</Button>
                  <Button type="button" class="button compact" disabled={disabled(request()) || Boolean(request().truncated)}
                    onClick={() => void send(request(), { action: request().kind === "question" ? "decline" : "cancel" })}>
                    {actionIcon("close")}{request().kind === "question" ? "Decline" : "Cancel request"}
                  </Button>
                </div>
              </form>
            }>
              <div class="interaction-actions">
                <Button type="button" class="button primary" disabled={disabled(request()) || Boolean(request().truncated)}
                  onClick={() => void send(request(), { action: "allow_once" })}>{actionIcon("check")}Allow once</Button>
                <Button type="button" class="button secondary" disabled={disabled(request())}
                  onClick={() => void send(request(), { action: "deny" })}>{actionIcon("close")}Deny</Button>
              </div>
            </Show>
          </Show>
          <Show when={Object.keys(draft().errors).length}>
            <p class="interaction-feedback interaction-warning" role="alert">{draft().errors._request || "Check the highlighted fields before sending."}</p>
          </Show>
          <Show when={feedback()?.status === "rejected" || feedback()?.status === "delivery_unknown"}>
            <p class="interaction-feedback interaction-warning" role="alert">{feedback()?.message}</p>
          </Show>
          <Show when={request().kind === "permission" && submitting()}>
            <p class="interaction-feedback" role="status">{feedback()?.status === "sending" ? "Sending response…" : "Checking response delivery…"}</p>
          </Show>
        </article>}</Show>
      </div>
    </section>
  </Show>;
}

function InteractionFieldInput(props: {
  field: InteractionField; id: string; requestKey: string; value: Value; error?: string; disabled: boolean;
  allowFreeform: boolean; compact?: boolean; onChange: (value: Value) => void;
}) {
  const description = () => [props.field.description ? `${props.id}-help` : "", props.error ? `${props.id}-error` : ""].filter(Boolean).join(" ") || undefined;
  const text = () => typeof props.value === "string" ? props.value : "";
  const selected = () => Array.isArray(props.value) ? props.value : [];
  const label = () => props.field.title || props.field.name;
  const choices = createMemo(() => props.field.type === "boolean"
    ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : props.field.options ?? []);
  const known = (value: string) => choices().some(option => option.value === value);
  const freeform = () => props.allowFreeform && (props.field.type === "select" || props.field.type === "multiselect");
  const [custom, setCustom] = createSignal(false);
  const [customText, setCustomText] = createSignal("");
  const customValue = () => props.field.type === "multiselect"
    ? selected().find(value => !known(value)) : typeof props.value === "string" && !known(props.value) ? props.value : undefined;
  const customSelected = () => freeform() && (custom() || customValue() !== undefined);
  createEffect(on(() => props.requestKey, () => { setCustom(false); setCustomText(customValue() ?? ""); }));
  const choice = () => customSelected() ? "other" : props.value === undefined ? undefined :
    `choice:${choices().findIndex(option => option.value === (props.field.type === "boolean" ? String(props.value) : props.value))}`;
  function choose(value: string | undefined) {
    setCustom(value === "other");
    if (value === "other") { props.onChange(customText()); return; }
    if (value === undefined) { props.onChange(undefined); return; }
    const option = choices()[Number(value.slice(7))];
    if (option) props.onChange(props.field.type === "boolean" ? option.value === "true" : option.value);
  }
  function editCustom(value: string) {
    setCustomText(value);
    if (props.field.type === "multiselect") props.onChange([...new Set([
      ...selected().filter(known), ...(value.trim() ? [value] : []),
    ])]);
    else props.onChange(value);
  }
  const selectOptions = createMemo(() => [
    ...choices().map((option, index) => ({ value: `choice:${index}`, label: option.label })),
    ...(freeform() ? [{ value: "other", label: "Other…" }] : []),
  ]);
  return <fieldset class="interaction-field" disabled={props.disabled}>
    <legend>{label()}{props.field.required ? " (required)" : " (optional)"}</legend>
    <Show when={props.field.description}><p id={`${props.id}-help`} class="interaction-note">{props.field.description}</p></Show>
    <Show when={props.field.type === "multiselect"} fallback={
      <Show when={props.field.type === "boolean" || props.field.type === "select"} fallback={
        <input id={props.id} type="text" inputMode={props.field.type === "integer" || props.field.type === "number" ? "decimal" : "text"}
          aria-label={label()} aria-required={props.field.required} aria-invalid={Boolean(props.error)}
          aria-describedby={description()} value={text()} maxLength={props.field.type === "string" ? Math.min(props.field.maxLength ?? 8192, 8192) : 128}
          onInput={event => props.onChange(event.currentTarget.value)} />
      }>
        <Show when={shortOptions(choices().map(option => option.label))} fallback={
          <SelectControl id={props.id} label={label()} required={props.field.required}
            invalid={Boolean(props.error)} describedBy={description()} disabled={props.disabled} clearable
            contentClass={props.compact ? undefined : "interaction-select-menu"}
            options={selectOptions()} value={choice()} onChange={choose} />
        }>
          <div class="interaction-options-inline" role="radiogroup" aria-label={label()} aria-required={props.field.required}>
            <For each={selectOptions()}>{option =>
              <label class="interaction-choice"><input type="radio" name={props.id} value={option.value}
                checked={choice() === option.value} aria-invalid={Boolean(props.error)} aria-describedby={description()}
                onChange={() => choose(option.value)} /><span>{option.label}</span></label>
            }</For>
            <Show when={props.value !== undefined}><Button type="button" class="button text-button compact interaction-clear"
              aria-label={`Clear ${label()}`} disabled={props.disabled} onClick={() => choose(undefined)}>{props.compact && <Icon name="close" />}Clear</Button></Show>
          </div>
        </Show>
      </Show>
    }>
      <div classList={{ "interaction-options-inline": shortOptions(choices().map(option => option.label)) }}>
      <For each={choices()}>{option =>
        <label class="interaction-choice"><input type="checkbox" checked={selected().includes(option.value)}
          aria-invalid={Boolean(props.error)} aria-describedby={description()}
          onChange={event => props.onChange(event.currentTarget.checked ? [...selected(), option.value] : selected().filter(value => value !== option.value))} />
          <span>{option.label}</span></label>
      }</For>
      <Show when={freeform()}><label class="interaction-choice"><input type="checkbox" checked={customSelected()}
        onChange={event => {
          setCustom(event.currentTarget.checked);
          if (!event.currentTarget.checked) props.onChange(selected().filter(known));
          else editCustom(customText());
        }} /><span>Other…</span></label></Show>
      </div>
    </Show>
    <Show when={customSelected()}>
      <input id={`${props.id}-custom`} type="text" aria-label={`Custom ${label()}`} placeholder="Enter your own value"
        value={customText()} maxLength={props.field.type === "multiselect" ? 512 : Math.min(props.field.maxLength ?? 8192, 8192)}
        aria-invalid={Boolean(props.error)} aria-describedby={description()} onInput={event => editCustom(event.currentTarget.value)} />
    </Show>
    <Show when={props.error}><p id={`${props.id}-error`} class="interaction-feedback interaction-warning" role="alert">{props.error}</p></Show>
  </fieldset>;
}
