import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import type { InspectionSnapshot, ShellDetail } from "../../../../src/protocol/session-inspection-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Button, Icon } from "../../components/index.ts";
import { copyText } from "../../shared/clipboard.ts";
import { formatDuration } from "../../shared/format.ts";
import { sessionToolsView } from "./controller.ts";

export type BackgroundTask = Extract<InspectionSnapshot, { kind: "tasks" }>["rows"][number];

export function TaskDetails(props: { task: BackgroundTask; actions: () => ApplicationActions }) {
  const [now, setNow] = createSignal(Date.now());
  const [detail, setDetail] = createSignal<ShellDetail>();
  const [notice, setNotice] = createSignal("");
  const [copied, setCopied] = createSignal(false);
  const running = () => props.task.status === "running" && !props.task.completedAt;
  const duration = () => {
    const end = running() ? now() : Date.parse(props.task.completedAt ?? "");
    return formatDuration(end - Date.parse(props.task.startedAt ?? ""));
  };
  createEffect(() => {
    if (!running() || !sessionToolsView.online) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(timer));
  });
  createEffect(() => {
    if (props.task.type !== "shell") return;
    if (!sessionToolsView.online || !sessionToolsView.shellDetails) {
      setDetail(undefined);
      setNotice(sessionToolsView.online ? "Update and reload the abr extension to view shell details." : "Shell details unavailable offline.");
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
      setNotice(result?.disabled ? "Tool details are disabled. Enable with abr ext details on." : result ? "" : "Shell details unavailable. Refresh to retry.");
    });
  });
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(copyTimer));
  async function copy(command: string) {
    try {
      await copyText(command);
      setCopied(true);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => setCopied(false), 1500);
    } catch { props.actions().notify("Could not copy command"); }
  }
  return <div class="background-detail">
    <Show when={duration()}>{value => <div>Duration: {value()}</div>}</Show>
    <Show when={notice() && !detail()}><div role="status">{notice()}</div></Show>
    <Show when={detail()}>{data => <>
      <div class="background-field">Command
        <Show when={data().command?.text && !data().command?.truncated}>
          <Button class="button icon-button" aria-label={copied() ? "Command copied" : "Copy command"} title="Copy command"
            onClick={() => void copy(data().command!.text)}><Icon name={copied() ? "check" : "copy"} /></Button>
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
