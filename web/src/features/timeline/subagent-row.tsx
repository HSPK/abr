import { Show, createMemo } from "solid-js";
import { cleanText as safe, type TimelineItem } from "../../domain/model.ts";
import { useSecondClock } from "../../shared/clock.ts";
import { formatElapsedHMS } from "../../shared/format.ts";
import { ActivityMarker } from "./activity-row.tsx";

function singleLine(value: unknown): string {
  return safe(value).replace(/\s+/g, " ").trim();
}

export function SubagentRow(props: {
  entry: TimelineItem;
  active?: () => boolean;
  onOpen: (event: MouseEvent & { currentTarget: HTMLButtonElement }) => void;
}) {
  const agent = () => props.entry.agentTask!;
  const label = createMemo(() => safe(agent().label));
  const state = createMemo(() => agent().state);
  const working = () => state() === "Working";
  const now = useSecondClock(() => working() && (props.active ? props.active() : true));

  const runningSince = createMemo(() => working() ? Date.parse(agent().startedAt ?? props.entry.event.timestamp) : NaN);
  const elapsedText = createMemo(() => {
    if (working()) {
      const startMs = runningSince();
      return Number.isFinite(startMs) ? formatElapsedHMS(Math.max(0, now() - startMs)) : "";
    }
    const current = agent();
    if (typeof current.durationMs === "number" && Number.isFinite(current.durationMs) && current.durationMs >= 0) {
      return formatElapsedHMS(current.durationMs);
    }
    const startMs = Date.parse(current.startedAt ?? "");
    const endMs = Date.parse(current.endedAt ?? "");
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      return formatElapsedHMS(Math.max(0, endMs - startMs));
    }
    return "";
  });

  const progressText = createMemo(() => {
    const current = agent();
    if (working()) return singleLine(current.currentActivity || current.description || "Running");
    if (current.state === "Failed") {
      const error = singleLine(current.error);
      return error ? `Failed · ${error}` : "Failed";
    }
    if (current.state === "Cancelled") return "Cancelled";
    if (current.state === "Completed") return singleLine(current.currentActivity || current.description || "Completed");
    return singleLine(current.currentActivity || current.description || "");
  });

  const summary = createMemo(() => `${label()}, ${safe(state())}${progressText() ? `, ${progressText()}` : ""}`);

  const progressState = () => {
    if (state() === "Working") return "running";
    if (state() === "Completed") return "completed";
    if (state() === "Failed") return "failed";
    return "pending";
  };

  return <div class="activity-entry subagent-task" data-sequence={props.entry.sequence} data-entry-key={props.entry.key}
    data-agent-id={agent().id} data-agent-status={state()} data-progress={progressState()}>
    <button type="button" class="activity-row subagent-row-button" data-detail-trigger="true"
      aria-label={`${summary()}${elapsedText() ? `, ${elapsedText()}` : ""}. Open subagent panel`}
      onClick={props.onOpen}>
      <ActivityMarker class="subagent-icon" icon="agents" />
      <strong class="subagent-name">{label()}</strong>
      <Show when={progressText()}><span class="subagent-progress">{progressText()}</span></Show>
      <Show when={elapsedText()}><span class="subagent-elapsed">{elapsedText()}</span></Show>
    </button>
  </div>;
}
