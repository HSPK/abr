import { For, Show, createEffect, createMemo, createSignal, createUniqueId, on } from "solid-js";
import { Popover } from "@kobalte/core/popover";
import { Button, EmptyState, Icon, LoadingPlaceholder, Notice } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import { contextPercent, reportTime, tokenCount } from "../../app/usage.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import type { AgentMode } from "../../../../src/protocol.ts";
import { formatClock, formatDuration, outputRate } from "../../shared/format.ts";
import { QuotaUsage } from "../session-tools/quota.tsx";
import { ContextComposition, showUsagePage } from "./context-details.tsx";
import { modelCatalogView as catalog } from "./model-catalog.ts";

const contextSize = (tokens: number) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 }).format(tokens);
const agentModes: readonly { id: AgentMode; label: string; description: string }[] = [
  { id: "interactive", label: "Default", description: "Ask before acting" },
  { id: "plan", label: "Plan", description: "Outline plan before editing" },
  { id: "autopilot", label: "Autopilot", description: "Run autonomously" },
];
const agentModeLabel = (mode: AgentMode | undefined) => agentModes.find(item => item.id === mode)?.label ?? "Default";

export function ComposerMetadata(props: { actions: () => ApplicationActions }) {
  const currentModel = () => view.controls.models.find(model => model.id === view.controls.modelId);
  const currentEffort = () => view.controls.reasoningEffort ??
    (currentModel()?.supportedReasoningEfforts?.length ? "—" : null);
  return <>
    <Show when={view.controls.canChangeMode || view.controls.agentMode}>
      <Popover open={view.composerPanel === "mode"} modal={false} preventScroll={false} placement="top-start" gutter={8}
        onOpenChange={open => {
          if (open) props.actions().openMode();
          else if (view.composerPanel === "mode") props.actions().closeComposerPanel();
        }}>
        <Popover.Trigger id="agent-mode-settings"
          class="button composer-meta-control composer-mode-button"
          data-agent-mode={view.controls.agentMode ?? "interactive"}
          disabled={view.composerPanel !== "mode" && (!view.controls.modelEnabled || !view.controls.canChangeMode)}
          aria-label={`Agent mode: ${agentModeLabel(view.controls.agentMode)}`}>
          <span class="composer-mode-dot" aria-hidden="true" />
          <span id="composer-agent-mode" class="composer-mode-label">{agentModeLabel(view.controls.agentMode)}</span>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content id="mode-popover" class="composer-popover mode-popover" aria-label="Agent mode"
            onCloseAutoFocus={event => {
              const focused = document.activeElement;
              if (focused instanceof HTMLElement && focused !== document.body && !focused.closest(".composer-popover")) event.preventDefault();
            }}>
            <Popover.Arrow class="composer-popover-arrow" />
            <div class="mode-options" role="group" aria-label="Agent modes">
              <For each={agentModes}>{option =>
                <Button class="button mode-option" data-agent-mode={option.id}
                  aria-pressed={(view.controls.agentMode ?? "interactive") === option.id}
                  disabled={!view.controls.modelEnabled || !view.controls.canChangeMode}
                  onClick={() => props.actions().applyMode(option.id)}>
                  <span class="composer-mode-dot" aria-hidden="true" />
                  <span class="mode-option-copy">
                    <span class="mode-option-label">{option.label}</span>
                    <span class="mode-option-desc">{option.description}</span>
                  </span>
                  <span class="mode-option-check" aria-hidden="true">✓</span>
                </Button>
              }</For>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover>
    </Show>
    <For each={["model", "usage"] as const}>{kind =>
    <Popover open={view.composerPanel === kind} modal={false} preventScroll={false} placement="top-start" gutter={8}
      onOpenChange={open => {
        if (open) kind === "model" ? props.actions().openModel() : props.actions().toggleUsage();
        else if (view.composerPanel === kind) props.actions().closeComposerPanel();
      }}>
      <Popover.Trigger id={kind === "model" ? "model-settings" : "usage-toggle"}
        class={`button ${kind === "model" ? "composer-model-button" : "usage-toggle composer-meta-control"}`}
        disabled={kind === "model" && view.composerPanel !== "model" && (!view.controls.modelEnabled || !view.controls.canChangeModel)}
        aria-label={kind === "model" ? "Change model" : "Context and token usage"}>
        <Show when={kind === "model"} fallback={<>
          <span class="context-meter" aria-hidden="true" data-known={contextPercent() !== null}
            style={{ "--context-fill": `${Math.min(100, contextPercent() ?? 0)}%` }} />
          <span class="usage-label">{contextPercent() === null ? "Usage" : `${contextPercent()}%`}</span>
        </>}>
          <span id="composer-model" class="composer-model" aria-label="Current model">{view.controls.model || "Model"}</span>
          <Show when={currentEffort()}>{effort => <span class="composer-effort" aria-label={effort() === "—" ? "Reasoning effort not reported" : `Reasoning effort: ${effort()}`}>{effort()}</span>}</Show>
          <Show when={view.usage?.context?.tokenLimit}>{limit => <span class="composer-effort" aria-label={`Current context length: ${tokenCount(limit())} tokens`}>{contextSize(limit())}</span>}</Show>
        </Show>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content id="composer-details" class={`composer-popover ${kind === "model" ? "model-popover" : ""}`} aria-label={kind === "model" ? "Model selection" : "Context and usage"}
          onCloseAutoFocus={event => {
            const focused = document.activeElement;
            if (focused instanceof HTMLElement && focused !== document.body && !focused.closest(".composer-popover")) event.preventDefault();
          }}>
          <Popover.Arrow class="composer-popover-arrow" />
          <div class="composer-popover-scroll">
            <Show when={kind === "model"} fallback={
              <Show when={view.usagePage === "context"} fallback={<UsageDetails actions={props.actions} />}>
                <ContextComposition actions={props.actions} />
              </Show>
            }><ModelChoices actions={props.actions} /></Show>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  }</For>
  </>;
}

function ModelChoices(props: { actions: () => ApplicationActions }) {
  const [selected, setSelected] = createSignal(view.controls.modelId ?? "");
  const [effort, setEffort] = createSignal<string | null>(view.controls.reasoningEffort ?? null);
  const [query, setQuery] = createSignal("");
  const effortGroup = createUniqueId();
  const contextGroup = createUniqueId();
  const modelsId = createUniqueId();
  let options: HTMLDivElement | undefined;
  const [contextTier, setContextTier] = createSignal<"default" | "long_context" | undefined>(view.controls.contextTier);
  const model = createMemo(() => catalog.rows.find(item => item.id === selected()));
  const matches = createMemo(() => {
    const terms = query().trim().toLowerCase().split(/\s+/);
    return catalog.rows.filter(item => terms.every(term => `${item.name} ${item.id}`.toLowerCase().includes(term)));
  });
  const efforts = () => model()?.supportedReasoningEfforts ?? [];
  const changed = () => selected() !== view.controls.modelId || efforts().length > 0 && effort() !== (view.controls.reasoningEffort ?? null)
    || contextTier() !== view.controls.contextTier;
  createEffect(on(() => catalog.binding, () => setQuery("")));
  createEffect(() => { query(); if (options) options.scrollTop = 0; });
  createEffect(() => {
    if (!catalog.loaded || catalog.loading) return;
    if (!catalog.rows.some(item => item.id === selected())) { setSelected(""); setEffort(null); }
    else if (effort() !== null && !efforts().includes(effort()!)) setEffort(null);
    if (!model()?.contextTiers?.some(tier => tier.id === contextTier())) setContextTier(undefined);
  });
  function apply() {
    if (model() && !catalog.loading && changed()) props.actions().applyModel(selected(), efforts().length ? effort() : undefined, contextTier());
  }
  function chooseModel(id: string) {
    setSelected(id);
    setEffort(id === view.controls.modelId ? view.controls.reasoningEffort ?? null : null);
    setContextTier(id === view.controls.modelId ? view.controls.contextTier : undefined);
  }
  return <>
        <div class="model-picker-grid">
        <section class="model-picker-list"><div class="model-list-heading">
          <div class="model-search"><Icon name="search" />
            <input type="search" aria-label="Search models" aria-controls={modelsId} placeholder="Search models" value={query()}
              maxLength={256} autocomplete="off" spellcheck={false} onInput={event => setQuery(event.currentTarget.value)}
              onKeyDown={event => {
                if (event.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (matches().length === 1 && view.controls.modelEnabled && !catalog.loading) chooseModel(matches()[0]!.id);
                } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const buttons = options?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
                  buttons?.[event.key === "ArrowDown" ? 0 : buttons.length - 1]?.focus();
                }
              }} />
          </div>
          <Button class="button icon-button model-refresh" aria-label="Refresh models"
            disabled={!catalog.supported || !catalog.online || catalog.loading} aria-busy={catalog.loading}
            onClick={() => props.actions().sessionTools.refresh("models")}><Icon name="refresh" /></Button>
        </div>
        <Show when={catalog.rows.length} fallback={
          <Show when={catalog.loading} fallback={<p class="field-help model-catalog-empty" role="status">
            {catalog.error || (!catalog.supported
              ? "Update abr and reload this session's extension to fetch models."
              : !catalog.online ? "Reconnect this session to load models." : "No models returned. Refresh to try again.")}
          </p>}>
            <LoadingPlaceholder variant="inline" text="Loading models…" />
          </Show>
        }>
          <div class="model-options-host">
            <div ref={options} id={modelsId} class="model-options" role="group" aria-label="Available models">
              <For each={matches()}>{model => <Button class="button model-option"
                aria-pressed={model.id === selected()} disabled={!view.controls.modelEnabled}
                onClick={() => chooseModel(model.id)}>{model.name}</Button>}</For>
              <Show when={!matches().length}><EmptyState layout="inline" class="model-catalog-empty" role="status" message="No matching models." /></Show>
            </div>
            <Show when={catalog.loading}><LoadingPlaceholder variant="overlay" label="Refreshing models" /></Show>
          </div>
        </Show>
        <Show when={catalog.rows.length && catalog.error}><p class="field-help" role="alert">{catalog.error}</p></Show>
        <Show when={catalog.rows.length && !catalog.supported}><p class="field-help">Reload the updated abr extension to enable model refresh.</p></Show>
        <Show when={catalog.truncated}><p class="field-help">The model list is shortened.</p></Show>
        </section>
        <Show when={efforts().length}>
          <div class="reasoning-options" role="radiogroup" aria-label="Reasoning effort">
            <h3>Effort</h3>
            <div class="reasoning-choices">
              <label class="effort-option" data-selected={effort() === null}>
                <input class="effort-input" type="radio" name={effortGroup} disabled={!view.controls.modelEnabled} checked={effort() === null} aria-label="Model default" onChange={() => setEffort(null)} />
                <span class="effort-default" aria-hidden="true">–</span><span>Default</span><span class="effort-check" aria-hidden="true">✓</span>
              </label>
              <For each={efforts()}>{(level, index) => <label class="effort-option" data-effort-rank={Math.min(index(), 4)} data-selected={effort() === level}>
                <input class="effort-input" type="radio" name={effortGroup} disabled={!view.controls.modelEnabled} checked={effort() === level} aria-label={level} onChange={() => setEffort(level)} />
                <span class="effort-scale" aria-hidden="true"><For each={[1, 2, 3, 4, 5]}>{bar =>
                  <span style={{ height: `${3 + bar * 2}px` }} data-active={level !== "none" && bar <= Math.ceil((index() + 1) / efforts().length * 5)} />
                }</For></span>
                <span class="effort-label">{level}</span><span class="effort-check" aria-hidden="true">✓</span>
              </label>}</For>
            </div>
          </div>
        </Show>
        </div>
        <section class="model-context-options">
          <h3>Context length</h3>
          <div class="model-context-row">
          <Show when={model()}>{selectedModel =>
          <Show when={selectedModel().contextTiers?.length} fallback={<>
            <Show when={selectedModel().contextWindowTokens}>{maximum =>
              <span class="context-capacity-label" title={`${tokenCount(maximum())} tokens maximum`}>{contextSize(maximum())} max</span>
            }</Show>
          </>}>
            <div class="context-choices" role="radiogroup" aria-label="Context length">
              <label class="context-option" data-selected={contextTier() === undefined}>
                <input type="radio" name={contextGroup} checked={contextTier() === undefined}
                  disabled={!view.controls.modelEnabled || catalog.loading} onChange={() => setContextTier(undefined)} />
                <span>Auto</span>
              </label>
              <For each={selectedModel().contextTiers}>{tier => <label class="context-option" data-selected={contextTier() === tier.id}
                title={`${tier.id === "default" ? "Default" : "Long context"}${tier.contextWindowTokens
                  ? ` · ${tokenCount(tier.contextWindowTokens)} tokens`
                  : tier.maxPromptTokens ? ` · ${tokenCount(tier.maxPromptTokens)} input tokens; total size not reported` : " · size not reported"}`}>
                <input type="radio" name={contextGroup} checked={contextTier() === tier.id}
                  disabled={!view.controls.modelEnabled || catalog.loading} onChange={() => setContextTier(tier.id)} />
                <span>{tier.contextWindowTokens ? contextSize(tier.contextWindowTokens) : tier.id === "default" ? "Default" : "Long"}</span>
              </label>}</For>
            </div>
          </Show>}</Show>
          <Button class="button primary model-apply" aria-label="Use model" disabled={!view.controls.modelEnabled || catalog.loading || !model() || !changed()} onClick={apply}>Apply</Button>
          </div>
        </section>
        <Notice id="model-error" class="notice danger" alert />
  </>;
}

function UsageDetails(props: { actions: () => ApplicationActions }) {
  return <div class="usage-details">
    <section><h3 class="usage-heading">Context window
      <span class="usage-context-actions">
        <Show when={view.usage?.context?.reportedAt}>{time => <time class="usage-updated" dateTime={time()} aria-label={`Context reported ${reportTime(time())}`}>{formatClock(time())}</time>}</Show>
        <Button id="usage-context-open" class="button icon-button usage-context-arrow" aria-label="View context composition" disabled={!view.selected}
          onClick={() => showUsagePage("context")}><Icon name="forward" /></Button>
      </span>
    </h3>
      <Show when={view.usage?.context} fallback={<p class="field-help">Context size has not been reported.</p>}>{context => <>
        <div class="context-bar" role="meter" aria-label="Context window used" aria-valuenow={context().currentTokens} aria-valuemin={0} aria-valuemax={Math.max(context().tokenLimit, context().currentTokens)}>
          <span style={{ width: `${Math.min(100, contextPercent() ?? 0)}%` }} />
        </div>
        <p class="usage-context-values">{tokenCount(context().currentTokens)} / {tokenCount(context().tokenLimit)} tokens</p>
      </>}</Show>
      <Show when={view.controls.contextTier}><p class="field-help">Context tier: {view.controls.contextTier === "long_context" ? "Long context" : "Default"}</p></Show>
    </section>
    <QuotaUsage actions={props.actions} />
    <section><h3 aria-label={`Latest model call${view.usage?.lastCall ? `, reported ${reportTime(view.usage.lastCall.reportedAt)}` : ""}`}>Latest call</h3>
      <Show when={view.usage?.lastCall} fallback={<p class="field-help">Token usage has not been reported.</p>}>{call => <>
        <Show when={call().model && call().model !== view.controls.modelId}><p class="field-help usage-model">{call().model}</p></Show>
        <dl class="usage-counts">
          <dt>Time / speed</dt><dd class="usage-timing"><span aria-label="Request duration">{formatDuration(call().durationMs) || "—"}</span>
            <span class="usage-unit" aria-hidden="true"> · </span>
            <span aria-label="Average output speed">{outputRate(call().outputTokens, call().durationMs) || "—"}</span>
          </dd>
          <dt>Tokens</dt><dd aria-label={`Input ${tokenCount(call().inputTokens)}, output ${tokenCount(call().outputTokens)}`}>
            {call().inputTokens === undefined ? "—" : tokenCount(call().inputTokens)} <span class="usage-unit">in</span>
            {" / "}{call().outputTokens === undefined ? "—" : tokenCount(call().outputTokens)} <span class="usage-unit">out</span>
          </dd>
          <Show when={call().cacheReadTokens !== undefined || call().cacheWriteTokens !== undefined}>
            <dt>Cache</dt><dd aria-label={`Cache read ${tokenCount(call().cacheReadTokens)}, cache write ${tokenCount(call().cacheWriteTokens)}`}>
              {call().cacheReadTokens === undefined ? "—" : tokenCount(call().cacheReadTokens)} <span class="usage-unit">read</span>
              {" / "}{call().cacheWriteTokens === undefined ? "—" : tokenCount(call().cacheWriteTokens)} <span class="usage-unit">write</span>
            </dd>
          </Show>
        </dl>
      </>}</Show>
    </section>
  </div>;
}
