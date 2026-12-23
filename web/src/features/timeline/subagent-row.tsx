import { Show, createMemo } from "solid-js";
import { cleanText as safe, type TimelineItem } from "../../domain/model.ts";
import { agentElapsed, agentProgressState, agentTiming } from "../../shared/agent-progress.ts";
import { useSecondClock } from "../../shared/clock.ts";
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
  const progressState = () => agentProgressState(state());
  const working = () => progressState() === "running";
  const now = useSecondClock(() => working() && (props.active ? props.active() : true));

  const timing = createMemo(() => {
    const current = agent();
    const times = working() ? { startedAt: current.startedAt ?? props.entry.event.timestamp } : current;
    return agentTiming(progressState(), times, "clamp");
  });
  const elapsedText = createMemo(() => agentElapsed(timing(), now));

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
