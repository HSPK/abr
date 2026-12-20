import { Show } from "solid-js";
import { useSecondClock } from "../../shared/clock.ts";
import { formatCompactTokens, formatElapsedHMS } from "../../shared/format.ts";
import type { TurnProgress } from "../../domain/types.ts";
import { ActivityMarker } from "./activity-row.tsx";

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
  return { text: parts.join(" "), aria: `This reply: ${ariaParts.join(", ")}` };
}

export function RunningRow(props: {
  startedAt: string;
  ownerKey: string;
  active: () => boolean;
  reconnecting?: boolean;
  progress?: TurnProgress;
}) {
  const now = useSecondClock(props.active);
  const elapsed = () => {
    const startMs = Date.parse(props.startedAt);
    return Number.isFinite(startMs) ? Math.max(0, now() - startMs) : 0;
  };
  const tokens = () => formatTurnTokens(props.progress?.inputTokens, props.progress?.outputTokens);
  return <div class="activity-row running-row" role="group" aria-label="Assistant progress"
    data-running-style="shimmer" data-started-at={props.startedAt} data-assistant-key={props.ownerKey}>
    <ActivityMarker><span class="running-mark" role="img" aria-label="Copilot is working" /></ActivityMarker>
    <span class="running-elapsed" role="timer" aria-live="off">{formatElapsedHMS(elapsed())}</span>
    <Show when={tokens().text}>
      <span class="running-sep" aria-hidden="true">&middot;</span>
      <span class="running-tokens" title={tokens().aria} aria-label={tokens().aria}>{tokens().text}</span>
    </Show>
    <Show when={props.reconnecting}>
      <span class="running-sep" aria-hidden="true">&middot;</span>
      <span>Reconnecting</span>
    </Show>
  </div>;
}
