import { Switch, Match, Show } from "solid-js";
import { view } from "../../app/state.ts";
import { useSecondClock } from "../../shared/clock.ts";
import { formatCompactTokens, formatElapsedHMS } from "../../shared/format.ts";
import type { RunningMarkStyle } from "../../shared/running-style.ts";
import type { TurnProgress } from "../../domain/types.ts";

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

export function RunningRow(props: {
  startedAt: string;
  entryKey?: string;
  sequence?: number;
  active?: () => boolean;
  style?: RunningMarkStyle;
  showTurnProgress?: boolean;
  fallbackProgress?: TurnProgress;
}) {
  const style = () => props.style ?? view.runningMarkStyle;
  const now = useSecondClock(() => props.active ? props.active() : true);
  const elapsed = () => {
    const startMs = Date.parse(props.startedAt);
    return Number.isFinite(startMs) ? Math.max(0, now() - startMs) : 0;
  };
  const turn = () => props.showTurnProgress ? view.usage?.turn : undefined;
  const toolLabel = () => {
    if (!props.showTurnProgress) return "";
    return formatTurnTool(turn() ?? props.fallbackProgress);
  };
  const tokens = () => {
    if (!props.showTurnProgress) return { text: "", aria: "" };
    const current = turn();
    return formatTurnTokens(current?.inputTokens, current?.outputTokens);
  };
  return <div class="running-row"
    data-running-style={style()}
    data-started-at={props.startedAt}
    data-entry-key={props.entryKey}
    data-sequence={props.sequence}>
    <RunningMark style={style()} />
    <span class="running-elapsed" role="timer" aria-live="off">{formatElapsedHMS(elapsed())}</span>
    <Show when={toolLabel()}>
      <span class="running-sep" aria-hidden="true">&middot;</span>
      <span class="running-tool" title={toolLabel()}>{toolLabel()}</span>
    </Show>
    <Show when={tokens().text}>
      <span class="running-sep" aria-hidden="true">&middot;</span>
      <span class="running-tokens" aria-label={tokens().aria}>{tokens().text}</span>
    </Show>
  </div>;
}
