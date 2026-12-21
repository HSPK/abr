import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { issueKey, type Project, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { closeDialog, onDialogClose, openDialog, view } from "../../app/state.ts";
import { Button } from "../../components/index.ts";
import { CreateIssue } from "./issue-create.tsx";

export interface IssueSource extends ProjectTarget { id: string; generation: string }
type Props = { actions(): ApplicationActions };
const dialog = "message-issue-dialog";
const [draft, setDraft] = createSignal<{ source: IssueSource; text: string }>();

export function issueFromMessage(source: IssueSource, text: string) {
  setDraft({ source, text: text.trim() });
  openDialog(dialog);
}

export function MessageIssueDialog(props: Props) {
  onCleanup(onDialogClose(dialog, () => setDraft(undefined)));
  createEffect(() => { if (!view.signedIn) setDraft(undefined); });
  return <Show keyed when={draft()}>{initial => {
    const { source, text } = initial;
    const title = text.split("\n", 1)[0]!.replace(/^#{1,6}\s+/, "").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 160);
    const current = () => draft() === initial && view.signedIn && view.inventorySessions.some(item =>
      item.id === source.id && item.generation === source.generation && item.machineId === source.machineId && item.cwd === source.cwd);
    return <CreateIssue request={props.actions().projectRequest} target={source} current={current}
      initial={{ status: "Todo", title, description: text === title ? "" : text, sessionIds: [source.id] }}
      close={() => { if (draft() === initial) closeDialog(dialog); }} />;
  }}</Show>;
}

export function SessionIssues(props: Props) {
  const [project, setProject] = createSignal<Project>();
  const [failed, setFailed] = createSignal(false);
  const [retry, setRetry] = createSignal(0);
  createEffect(() => {
    retry();
    view.projectRefresh;
    setFailed(false);
    setProject(undefined);
    if (!view.signedIn || !view.dialogs["inspector-dialog"]) return;
    const session = view.inventorySessions.find(item => item.id === view.inspector.id && item.generation === view.inspector.generation);
    if (!session?.cwd) return;
    const controller = new AbortController();
    const request = props.actions().projectRequest;
    const key = projectKey(session.machineId, session.cwd);
    setProject(request.cached(key));
    void request(session, undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setProject(request.cached(key) ?? result);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    onCleanup(() => controller.abort());
  });
  const issues = createMemo(() => project()?.plan?.issues.filter(issue => issue.sessionIds.includes(view.inspector.id!)));
  return <Show when={issues()?.length || failed()}>
    <div><dt>Issues</dt><dd>
      <For each={issues()}>{issue =>
        <Button class="button text-button compact session-issue" onClick={() => {
          const { machineId, cwd } = project()!;
          closeDialog("inspector-dialog");
          props.actions().openProject(projectKey(machineId, cwd), issue.id);
        }}>{issueKey(project()!, issue.id)} {issue.title}</Button>
      }</For>
      <Show when={failed()}><Button class="button text-button compact" onClick={() => setRetry(value => value + 1)}>Retry issues</Button></Show>
    </dd></div>
  </Show>;
}
