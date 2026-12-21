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

function sameSource(a?: IssueSource, b?: IssueSource) {
  return a === b || Boolean(a && b && a.id === b.id && a.generation === b.generation &&
    a.machineId === b.machineId && a.cwd === b.cwd);
}

export function SessionIssues(props: Props) {
  const source = createMemo(() => {
    if (!view.signedIn || !view.dialogs["inspector-dialog"]) return;
    const { id, generation, machineId } = view.inspector;
    const session = view.inventorySessions.find(item => item.id === id && item.generation === generation && item.machineId === machineId);
    if (session?.cwd) return { id: session.id, generation: session.generation, machineId: session.machineId, cwd: session.cwd };
  }, undefined, { equals: sameSource });
  const [loaded, setLoaded] = createSignal<{ source: IssueSource; project?: Project }>();
  const [failed, setFailed] = createSignal(false);
  const [retry, setRetry] = createSignal(0);
  createEffect(() => {
    const session = source();
    setFailed(false);
    if (!session) {
      if (!view.signedIn) setLoaded(undefined);
      else setLoaded(previous => previous && { source: previous.source });
      return;
    }
    retry();
    view.projectRefresh;
    const controller = new AbortController();
    const request = props.actions().projectRequest;
    const key = projectKey(session.machineId, session.cwd);
    // Project cache entries do not identify the inspected session generation.
    setLoaded(previous => previous && sameSource(previous.source, session)
      ? { source: session, project: request.cached(key) ?? previous.project } : undefined);
    void request(session, undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setLoaded({ source: session, project: request.cached(key) ?? result });
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    onCleanup(() => controller.abort());
  });
  const issues = createMemo(() => {
    const current = loaded();
    if (current && current.source === source()) {
      return current.project?.plan?.issues.filter(issue => issue.sessionIds.includes(current.source.id));
    }
  });
  return <Show when={issues()?.length || failed()}>
    <div><dt>Issues</dt><dd>
      <For each={issues()}>{issue => {
        const session = source()!;
        return <Button class="button text-button compact session-issue" onClick={() => {
          if (source() !== session) return;
          closeDialog("inspector-dialog");
          props.actions().openProject(projectKey(session.machineId, session.cwd), issue.id);
        }}>{issueKey(session, issue.id)} {issue.title}</Button>;
      }}</For>
      <Show when={failed()}><Button class="button text-button compact" onClick={() => setRetry(value => value + 1)}>Retry issues</Button></Show>
    </dd></div>
  </Show>;
}
