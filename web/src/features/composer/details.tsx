import { For, Index, Show, createEffect, createMemo, createSelector, createSignal, createUniqueId, on, onCleanup, untrack } from "solid-js";
import { Popover } from "@kobalte/core/popover";
import { Button, EmptyState, Icon, Notice, PopoverTrigger } from "../../components/index.ts";
import { view, type ModelOption } from "../../app/state.ts";
import { contextPercent, reportTime, tokenCount } from "../../app/usage.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import type { AgentMode } from "../../../../src/protocol.ts";
import { formatClock, formatDuration, outputRate } from "../../shared/format.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import { createScrollIndicator } from "../../shared/scrollbar.ts";
import { QuotaUsage } from "../session-tools/quota.tsx";
import { ContextComposition, showUsagePage } from "./context-details.tsx";
import { modelCatalogView as catalog } from "./model-catalog.ts";

let compactTokens: Intl.NumberFormat | undefined;
const contextSize = (tokens: number) =>
  (compactTokens ??= new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 })).format(tokens);
function contextChoice({ id, contextWindowTokens, maxPromptTokens }: NonNullable<ModelOption["contextTiers"]>[number]) {
  const label = contextWindowTokens ? contextSize(contextWindowTokens) : id === "default" ? "Default" : "Long";
  const capacity = contextWindowTokens ? `${tokenCount(contextWindowTokens)} tokens`
    : maxPromptTokens ? `${tokenCount(maxPromptTokens)} input tokens; total size not reported` : "size not reported";
  return { label, title: `${id === "default" ? "Default" : "Long context"} · ${capacity}` };
}

const agentModes: readonly { id: AgentMode; icon: string; label: string; description: string }[] = [
  { id: "interactive", icon: "agents", label: "Default", description: "Ask before acting" },
  { id: "plan", icon: "plan", label: "Plan", description: "Outline plan before editing" },
  { id: "autopilot", icon: "autopilot", label: "Autopilot", description: "Run autonomously" },
];

export function ComposerMetadata(props: { actions: () => ApplicationActions }) {
  const mode = () => agentModes.find(item => item.id === view.controls.agentMode) ?? agentModes[0]!;
  const canPick = () => view.controls.modelEnabled && view.controls.canChangeModel;
  const usage = () => view.composerPanel === "usage";
  const pickerOpen = () => view.composerPanel === "model" || usage();
  // Direct Usage opens need no catalog. Keep an existing picker for Back, including its scroll position.
  const keepPicker = createMemo<boolean>(mounted => view.composerPanel === "model" || mounted && usage(), false);
  return <>
    <Show when={view.controls.canChangeMode || view.controls.agentMode}>
      <Popover open={view.composerPanel === "mode"} modal={false} preventScroll={false} placement="top-start" gutter={8}
        onOpenChange={open => {
          if (open) props.actions().openMode();
          else if (view.composerPanel === "mode") props.actions().closeComposerPanel();
        }}>
        <PopoverTrigger id="agent-mode-settings"
          class="button icon-button composer-mode-button"
          data-agent-mode={mode().id}
          disabled={view.composerPanel !== "mode" && (!view.controls.modelEnabled || !view.controls.canChangeMode)}
          aria-label={`Agent mode: ${mode().label}`} title={`Agent mode: ${mode().label}`}>
          <Icon id="composer-agent-mode" name={mode().icon} />
        </PopoverTrigger>
        <Popover.Portal>
          <Popover.Content id="mode-popover" class="composer-popover mode-popover" aria-label="Agent mode"
            onCloseAutoFocus={event => {
              const focused = document.activeElement;
              if (focused instanceof HTMLElement && focused !== document.body && !focused.closest(".composer-popover")) event.preventDefault();
            }}>
            <Popover.Arrow class="composer-popover-arrow" />
            <div class="mode-options" role="group" aria-label="Agent modes">
              <For each={agentModes}>{option =>
                <Button class="button menu-row mode-option" data-agent-mode={option.id}
                  aria-pressed={(view.controls.agentMode ?? "interactive") === option.id}
                  disabled={!view.controls.modelEnabled || !view.controls.canChangeMode}
                  onClick={() => props.actions().applyMode(option.id)}>
                  <Icon name={option.icon} />
                  <span class="mode-option-copy">
                    <span class="mode-option-label">{option.label}</span>
                    <span class="mode-option-desc">{option.description}</span>
                  </span>
                  <Icon name="check" />
                </Button>
              }</For>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover>
    </Show>
    <Popover open={pickerOpen()} modal={false} preventScroll={false} placement="top-start" gutter={8}
      getAnchorRect={anchor => {
        // Reposition on page changes without waiting for the next resize observation.
        view.composerPanel; view.usagePage;
        return anchor?.getBoundingClientRect();
      }}
      onOpenChange={open => {
        if (open) canPick() ? props.actions().openModel() : props.actions().toggleUsage();
        else if (pickerOpen()) props.actions().closeComposerPanel();
      }}>
      <PopoverTrigger id="model-settings" class="button composer-model-button" disabled={!view.selected && !canPick()}
        aria-label={canPick() ? "Change model" : "Context and token usage"}>
        <span id="composer-model" class="composer-model" aria-label="Current model">{view.controls.model || "Model"}</span>
        <Icon name="chevron" />
      </PopoverTrigger>
      <Popover.Portal>
        <Popover.Content id="composer-details" class={`composer-popover ${usage() ? "" : "model-popover"}`} aria-label={usage() ? "Context and usage" : "Model selection"}
          onOpenAutoFocus={event => {
            if (untrack(usage) || !(event.target instanceof HTMLElement)) return;
            event.preventDefault();
            event.target.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={event => {
            const focused = document.activeElement;
            if (focused instanceof HTMLElement && focused !== document.body && !focused.closest(".composer-popover")) event.preventDefault();
          }}>
          <Popover.Arrow class="composer-popover-arrow" />
          <Show when={keepPicker() && view.controls.canChangeModel}>
            <div hidden={usage()} class="model-picker"><ModelChoices actions={props.actions} /></div>
          </Show>
          <Show when={usage()}>
            <Show when={view.usagePage === "summary"}>
              <UsageSummary actions={props.actions} canPick={canPick()} />
            </Show>
            <div class="composer-popover-scroll">
              <Show when={view.usagePage === "context"} fallback={<UsageDetails actions={props.actions} />}>
                <ContextComposition actions={props.actions} />
              </Show>
            </div>
          </Show>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  </>;
}

function UsageSummary(props: { actions: () => ApplicationActions; canPick?: boolean }) {
  const currentEffort = createMemo(() => view.controls.reasoningEffort ??
    (view.controls.models.find(model => model.id === view.controls.modelId)?.supportedReasoningEfforts?.length ? "—" : null));
  return <div class="model-summary">
    <Show when={currentEffort() || view.usage?.context?.tokenLimit}><span>Current</span></Show>
    <Show when={currentEffort()}>{effort => <span class="composer-effort" aria-label={effort() === "—" ? "Reasoning effort not reported" : `Reasoning effort: ${effort()}`}>{effort()}</span>}</Show>
    <Show when={view.usage?.context?.tokenLimit}>{limit => <span class="composer-context-size" aria-label={`Current context length: ${tokenCount(limit())} tokens`}>{contextSize(limit())}</span>}</Show>
    <Button id="usage-back" class="button usage-toggle" hidden={!props.canPick} aria-label="Back to model selection"
      onClick={() => {
        props.actions().openModel();
        document.getElementById("usage-toggle")?.focus({ preventScroll: true });
      }}>
      <Icon name="back" />Model
    </Button>
  </div>;
}

function ModelChoices(props: { actions: () => ApplicationActions }) {
  const [selected, setSelected] = createSignal(view.controls.modelId ?? "");
  const isSelected = createSelector(selected);
  const percent = createMemo(() => view.composerPanel === "model" && view.selected ? contextPercent() : null);
  const [effort, setEffort] = createSignal<string | null>(view.controls.reasoningEffort ?? null);
  const [query, setQuery] = createSignal("");
  const effortGroup = createUniqueId();
  const contextGroup = createUniqueId();
  const modelsId = createUniqueId();
  let options: HTMLDivElement | undefined;
  const showScrollbar = createScrollIndicator();
  const [contextTier, setContextTier] = createSignal<"default" | "long_context" | undefined>(view.controls.contextTier);
  // Key buttons by ID so the first inspection can replace session metadata without losing focus.
  const rows = createMemo(() => catalog.rows);
  const models = createMemo(() => new Map(rows().map(item => [item.id, item])));
  const model = createMemo(() => models().get(selected()));
  const maxEfforts = createMemo(() => Math.max(0, ...rows().map(item => item.supportedReasoningEfforts?.length ?? 0)));
  const hasContext = createMemo(() => rows().some(item => item.contextTiers?.length || item.contextWindowTokens));
  const search = createMemo(() => query().trim().toLowerCase().replace(/\s+/g, " "));
  const searching = createMemo(() => !!search());
  const searchRows = createMemo(() => searching()
    ? rows().map(({ id, name }) => ({ id, text: `${name} ${id}`.toLowerCase() })) : []);
  const matches = createMemo(() => {
    const text = search();
    if (!text) return rows().map(row => row.id);
    const terms = text.split(" ");
    const ids: string[] = [];
    for (const row of searchRows()) {
      if (terms.every(term => row.text.includes(term))) ids.push(row.id);
    }
    return ids;
  }, [], { equals: sameOrder });
  const efforts = () => model()?.supportedReasoningEfforts ?? [];
  const changed = () => selected() !== view.controls.modelId || efforts().length > 0 && effort() !== (view.controls.reasoningEffort ?? null)
    || contextTier() !== view.controls.contextTier;
  createEffect(on(() => catalog.binding, () => setQuery("")));
  createEffect(on(query, () => { if (options) options.scrollTop = 0; }, { defer: true }));
  function revealSelection(list: HTMLElement) {
    const current = list.querySelector<HTMLElement>('[aria-pressed="true"], [data-selected="true"]');
    if (!current || !list.clientHeight) return;
    if (current.offsetTop < list.scrollTop || current.offsetTop + current.offsetHeight > list.scrollTop + list.clientHeight) {
      const rowsAbove = Math.max(0, Math.floor((list.clientHeight / current.offsetHeight - 1) / 2));
      list.scrollTop = current.offsetTop - rowsAbove * current.offsetHeight;
    }
  }
  function trackList(list: HTMLDivElement) {
    let lastHeight = 0;
    const observer = new ResizeObserver(() => {
      const height = list.clientHeight;
      // Usage temporarily hides the list. Returning is not a viewport resize.
      if (!height || height === lastHeight) return;
      if (!lastHeight || height < lastHeight) revealSelection(list);
      lastHeight = height;
    });
    observer.observe(list);
    onCleanup(() => observer.disconnect());
  }
  let positioned = false;
  createEffect(() => {
    if (positioned || !options || view.composerPanel !== "model" || !rows().length) return;
    if (query() || selected() !== view.controls.modelId || options.scrollTop) {
      positioned = true;
      return;
    }
    // A short cached list can be replaced by a full catalog on first open.
    positioned = catalog.loaded || !catalog.supported;
    revealSelection(options);
  });
  createEffect(() => {
    if (!catalog.loaded || catalog.loading) return;
    if (!model()) { setSelected(""); setEffort(null); }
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
    <div class="model-picker-grid" classList={{ "has-effort": maxEfforts() > 0 }}
      style={{ "--effort-rows": maxEfforts() ? maxEfforts() + 1 : 0 }}>
      <section class="model-picker-list">
        <div class="model-search"><Icon name="search" />
          <input type="search" aria-label="Search models" aria-controls={modelsId} placeholder="Search models" value={query()}
            maxLength={256} autocomplete="off" spellcheck={false} onInput={event => setQuery(event.currentTarget.value)}
            onKeyDown={event => {
              if (event.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") {
                event.preventDefault();
                if (matches().length === 1 && view.controls.modelEnabled) chooseModel(matches()[0]!);
              } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const buttons = options?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
                buttons?.[event.key === "ArrowDown" ? 0 : buttons.length - 1]?.focus();
              }
            }} />
        </div>
        <div ref={element => { options = element; trackList(element); }} id={modelsId} class="model-options" role="group" aria-label="Available models" aria-busy={catalog.loading} onScroll={event => showScrollbar(event.currentTarget)}
          style={{ "--catalog-rows": rows().length || (catalog.loading ? undefined : 0) }}>
          <Show when={rows().length} fallback={
            <p class="field-help model-catalog-empty" role="status">
              {catalog.loading ? "Loading models…" : catalog.error || (!catalog.supported
                ? "Update abr and reload this session's extension to fetch models."
                : !catalog.online ? "Reconnect this session to load models." : "No models returned. Reopen the picker to try again.")}
            </p>
          }>
            <For each={matches()}>{id => <Button class="button menu-row model-option"
              aria-pressed={isSelected(id)} disabled={!view.controls.modelEnabled}
              onClick={() => chooseModel(id)}><span>{models().get(id)?.name}</span><Icon name="check" /></Button>}</For>
            <Show when={!matches().length}><EmptyState layout="inline" class="model-catalog-empty" role="status" message="No matching models." /></Show>
          </Show>
        </div>
        <Show when={rows().length && catalog.error}><p class="field-help" role="alert">{catalog.error}</p></Show>
        <Show when={rows().length && !catalog.supported}><p class="field-help">Reload the updated abr extension to enable model refresh.</p></Show>
        <Show when={catalog.truncated}><p class="field-help">The model list is shortened.</p></Show>
      </section>
      <Show when={efforts().length} fallback={
        <Show when={maxEfforts()}><div><h3>Effort</h3><span class="model-unavailable">Unavailable</span></div></Show>
      }>
        <div class="reasoning-options" role="radiogroup" aria-label="Reasoning effort">
          <h3>Effort</h3>
          <div ref={trackList} class="reasoning-choices">
            <label class="menu-row effort-option" data-selected={effort() === null}>
              <input class="effort-input" type="radio" name={effortGroup} disabled={!view.controls.modelEnabled} checked={effort() === null} aria-label="Model default" onChange={() => setEffort(null)} />
              <span>Default</span><Icon name="check" />
            </label>
            <For each={efforts()}>{level => <label class="menu-row effort-option" data-selected={effort() === level}>
              <input class="effort-input" type="radio" name={effortGroup} disabled={!view.controls.modelEnabled} checked={effort() === level} aria-label={level} onChange={() => setEffort(level)} />
              <span class="effort-label">{level === "xhigh" ? "X-High" : level}</span><Icon name="check" />
            </label>}</For>
          </div>
        </div>
      </Show>
    </div>
    <Show when={hasContext()}>
      <section class="model-context-options">
        <h3>Context length</h3>
        <Show when={model()?.contextTiers?.length} fallback={
          <Show when={model()?.contextWindowTokens} fallback={<span class="model-unavailable">Not reported</span>}>{maximum =>
            <span class="context-capacity-label" title={`${tokenCount(maximum())} tokens maximum`}>{contextSize(maximum())} max</span>
          }</Show>
        }>
          <div class="context-choices" role="radiogroup" aria-label="Context length">
            <label class="context-option" data-selected={contextTier() === undefined}>
              <input type="radio" name={contextGroup} checked={contextTier() === undefined}
                disabled={!view.controls.modelEnabled} onChange={() => setContextTier(undefined)} />
              <span>Auto</span>
            </label>
            <Index each={model()?.contextTiers}>{tier => {
              const choice = createMemo(() => contextChoice(tier()));
              return <label class="context-option" data-selected={contextTier() === tier().id} title={choice().title}>
                <input type="radio" name={contextGroup} checked={contextTier() === tier().id}
                  disabled={!view.controls.modelEnabled} onChange={() => setContextTier(tier().id)} />
                <span>{choice().label}</span>
              </label>;
            }}</Index>
          </div>
        </Show>
      </section>
    </Show>
    <div class="model-picker-footer">
      <Button id="usage-toggle" class="button usage-toggle" hidden={!view.selected} aria-label="Context and token usage"
        onClick={() => {
          props.actions().toggleUsage();
          document.getElementById("usage-back")?.focus({ preventScroll: true });
        }}>
        <Show when={percent() !== null}>
          <span class="context-meter" aria-hidden="true" style={{ "--context-fill": `${Math.min(100, percent() ?? 0)}%` }} />
          <span class="usage-label">{percent()}%</span>
        </Show>
        Usage<Icon name="forward" />
      </Button>
      <Button class="button primary model-apply" aria-label="Use model" disabled={!view.controls.modelEnabled || catalog.loading || !model() || !changed()} onClick={apply}>Apply</Button>
    </div>
    <Notice id="model-error" class="notice danger" alert />
  </>;
}

function UsageDetails(props: { actions: () => ApplicationActions }) {
  const percent = createMemo(contextPercent);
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
          <span style={{ width: `${Math.min(100, percent() ?? 0)}%` }} />
        </div>
        <p class="usage-context-values">{tokenCount(context().currentTokens)} / {tokenCount(context().tokenLimit)} tokens · {percent()}%</p>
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
