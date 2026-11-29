import { Switch, Match } from "solid-js";
import { view } from "../../app/state.ts";
import { useSecondClock } from "../../shared/clock.ts";
import { formatElapsedHMS } from "../../shared/format.ts";
import type { RunningMarkStyle } from "../../shared/running-style.ts";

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

export function RunningRow(props: {
  startedAt: string;
  entryKey?: string;
  sequence?: number;
  active?: () => boolean;
  style?: RunningMarkStyle;
}) {
  const style = () => props.style ?? view.runningMarkStyle;
  const now = useSecondClock(() => props.active ? props.active() : true);
  const elapsed = () => {
    const startMs = Date.parse(props.startedAt);
    return Number.isFinite(startMs) ? Math.max(0, now() - startMs) : 0;
  };
  return <div class="running-row"
    data-running-style={style()}
    data-started-at={props.startedAt}
    data-entry-key={props.entryKey}
    data-sequence={props.sequence}>
    <RunningMark style={style()} />
    <span class="running-elapsed" role="timer" aria-live="off">{formatElapsedHMS(elapsed())}</span>
  </div>;
}
