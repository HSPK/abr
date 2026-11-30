import { Switch, Match, Show } from "solid-js";
import { view } from "../../app/state.ts";
import { Icon } from "../../components/index.ts";
import { useSecondClock } from "../../shared/clock.ts";
import { formatCompactTokens, formatElapsedHMS } from "../../shared/format.ts";
import type { RunningMarkStyle } from "../../shared/running-style.ts";
import type { ToolGroupSummary, TurnProgress } from "../../domain/types.ts";

export function RunningMark(props: { style?: RunningMarkStyle; decorative?: boolean }) {
  const style = () => props.style ?? view.runningMarkStyle;
  return (
    <span
      class="running-mark"
      data-running-style={style()}
      role={props.decorative ? undefined : "img"}
      aria-label={props.decorative ? undefined : "Copilot is working"}
      aria-hidden={props.decorative ? "true" : undefined}
    >
      <Switch>
        <Match when={style() === "dots"}>
          <span class="rm-dot" aria-hidden="true" />
          <span class="rm-dot" aria-hidden="true" />
          <span class="rm-dot" aria-hidden="true" />
        </Match>
        <Match when={style() === "beacon"}>
          <span class="rm-beacon-ring" aria-hidden="true" />
          <span class="rm-beacon-core" aria-hidden="true" />
        </Match>
        <Match when={style() === "arc"}>
          <span class="rm-arc" aria-hidden="true" />
        </Match>
        <Match when={style() === "shimmer"}>
          <span class="rm-shimmer-dot" aria-hidden="true" />
        </Match>
      </Switch>
    </span>
  );
}

function formatTurnTool(progress: TurnProgress | undefined): string {
  if (!progress || progress.toolCount <= 0) return "";
  if (progress.activeToolCount > 0 && progress.currentToolIndex) {
    const name = progress.currentToolName ? ` ${progress.currentToolName}` : "";
    const extra = progress.activeToolCount > 1 ? ` +${progress.activeToolCount - 1}` : "";
    return `#${progress.currentToolIndex}${name}${extra}`;
  }
  return `${progress.toolCount} ${progress.toolCount === 1 ? "tool" : "tools"}`;
}

function formatTurnTokens(inputTokens: number | undefined, outputTokens: number | undefined): { text: string; aria: string } {
  const input = typeof inputTokens === "number" && inputTokens > 0 ? inputTokens : 0;
  const output = typeof outputTokens === "number" && outputTokens > 0 ? outputTokens : 0;
  if (input === 0 && output === 0) return { text: "", aria: "" };
  const parts: string[] = [];
  const ariaParts: string[] = [];
  if (input > 0) {
    const compact = formatCompactTokens(input);
    parts.push(`\u2191${compact}`);
    ariaParts.push(`${compact} input tokens`);
  }
  if (output > 0) {
    const compact = formatCompactTokens(output);
    parts.push(`\u2193${compact}`);
    ariaParts.push(`${compact} output tokens`);
  }
  return { text: parts.join(" "), aria: ariaParts.join(", ") };
}

function RunnerText(props: { tool: string; tokens: { text: string; aria: string }; elapsed: string; live?: boolean }) {
  return <>
    <Show when={props.tool}>
      <span class="running-tool" title={props.tool}>{props.tool}</span>
      <span class="running-sep" aria-hidden="true">&middot;</span>
    </Show>
    <Show when={props.tokens.text}>
      <span class="running-tokens" aria-label={props.tokens.aria}>{props.tokens.text}</span>
      <span class="running-sep" aria-hidden="true">&middot;</span>
    </Show>
    <span class="running-elapsed" role={props.live ? "timer" : undefined} aria-live={props.live ? "off" : undefined}>{props.elapsed}</span>
  </>;
}

export function RunningRow(props: {
  startedAt: string;
  entryKey?: string;
  sequence?: number;
  active?: () => boolean;
  style?: RunningMarkStyle;
  showTurnProgress?: boolean;
  turnProgress?: TurnProgress | null;
  fallbackProgress?: TurnProgress;
}) {
  const style = () => props.style ?? view.runningMarkStyle;
  const now = useSecondClock(() => props.active ? props.active() : true);
  const elapsed = () => {
    const startMs = Date.parse(props.startedAt);
    return Number.isFinite(startMs) ? Math.max(0, now() - startMs) : 0;
  };
  const progress = () => {
    if (!props.showTurnProgress) return undefined;
    if (props.turnProgress !== undefined) return props.turnProgress ?? undefined;
    return view.usage?.turn ?? props.fallbackProgress;
  };
  const toolLabel = () => formatTurnTool(progress());
  const tokens = () => {
    const current = progress();
    return formatTurnTokens(current?.inputTokens, current?.outputTokens);
  };
  return <div class="running-row"
    data-running-style={style()}
    data-started-at={props.startedAt}
    data-entry-key={props.entryKey}
    data-sequence={props.sequence}>
    <RunningMark style={style()} />
    <RunnerText tool={toolLabel()} tokens={tokens()} elapsed={formatElapsedHMS(elapsed())} live />
  </div>;
}

export function ToolGroupRow(props: {
  summary: ToolGroupSummary;
  entryKey?: string;
  sequence?: number;
}) {
  const count = () => Math.max(props.summary.toolCount, props.summary.completedCount);
  const toolLabel = () => {
    const n = count();
    return n > 0 ? `${n} ${n === 1 ? "tool" : "tools"}` : "";
  };
  const elapsed = () => formatElapsedHMS(props.summary.durationMs);
  const tokens = () => formatTurnTokens(props.summary.inputTokens, props.summary.outputTokens);
  const ariaLabel = () => [toolLabel(), tokens().aria, elapsed()].filter(Boolean).join(", ");
  return <div class="tool-group-row"
    data-entry-key={props.entryKey}
    data-sequence={props.sequence}
    data-tool-count={count()}
    aria-label={ariaLabel() || undefined}>
    <span class="tool-group-mark" aria-hidden="true">
      <Icon name="check" />
    </span>
    <RunnerText tool={toolLabel()} tokens={tokens()} elapsed={elapsed()} />
  </div>;
}
