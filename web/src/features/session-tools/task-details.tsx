import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { InspectionSnapshot, ShellDetail } from "../../../../src/protocol/session-inspection-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { CopyButton } from "../../components/copy-button.tsx";
import { useSecondClock } from "../../shared/clock.ts";
import { formatDuration } from "../../shared/format.ts";
import { sessionToolsView } from "./controller.ts";

export type BackgroundTask = Extract<InspectionSnapshot, { kind: "tasks" }>["rows"][number];

export function TaskDetails(props: { task: BackgroundTask; actions: () => ApplicationActions }) {
  const [detail, setDetail] = createSignal<ShellDetail>();
  const [notice, setNotice] = createSignal("");
  const running = () => props.task.status === "running" && !props.task.completedAt;
  const now = useSecondClock(() => running() && sessionToolsView.online);
  const startedAt = createMemo(() => Date.parse(props.task.startedAt ?? ""));
  const duration = () => {
    const end = running() ? now() : Date.parse(props.task.completedAt ?? "");
    return formatDuration(end - startedAt());
  };
  createEffect(() => {
    if (props.task.type !== "shell") return;
    if (!sessionToolsView.online || !sessionToolsView.shellDetails) {
      setDetail(undefined);
      setNotice(sessionToolsView.online ? "Update and reload the erga extension to view shell details." : "Shell details unavailable offline.");
      return;
    }
    const slot = sessionToolsView.slots.tasks;
    if (running()) slot.updatedAt;
    else if (slot.refreshing) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    const { id, startedAt } = props.task;
    setNotice("Loading shell details…");
    void props.actions().sessionTools.readShellDetail({ id, startedAt }, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setDetail(result?.disabled ? undefined : result);
      setNotice(result?.disabled ? "Tool details are disabled. Enable with erga ext details on." : result ? "" : "Shell details unavailable. Refresh to retry.");
    });
  });
  return <div class="background-detail">
    <Show when={duration()}>{value => <div>Duration: {value()}</div>}</Show>
    <Show when={notice() && !detail()}><div role="status">{notice()}</div></Show>
    <Show when={detail()}>{data => <>
      <div class="background-field">Command
        <Show when={data().command?.text && !data().command?.truncated}>
          <CopyButton label="Copy command" copiedLabel="Command copied" value={() => data().command!.text} />
        </Show>
      </div>
      <pre>{data().command?.text || "Command unavailable"}</pre>
      <Show when={data().command?.truncated}>Command truncated</Show>
      <div class="background-field">{data().outputSource === "recent" ? "Recent output" : "Output"}</div>
      <pre>{data().output ? data().output?.text || "No output yet" : "Output unavailable"}</pre>
      <Show when={data().output?.truncated}><div>Output truncated</div></Show>
    </>}</Show>
  </div>;
}
