import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { issueKey, type Project, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { closeDialog, view } from "../../app/state.ts";
import { Button } from "../../components/index.ts";
import { CreateIssue } from "./issue-create.tsx";
import { singleLineIssueText } from "./issues-model.ts";

export interface IssueSource extends ProjectTarget { id: string; generation: string }
type IssueLink = { session: IssueSource; id: number; title: string };
type Props = { actions(): ApplicationActions };
const [draft, setDraft] = createSignal<{ source: IssueSource; text: string } | { target: ProjectTarget; originRoute?: string }>();

export function newSidebarIssue(target: ProjectTarget, originRoute?: string) {
  setDraft({ target, originRoute });
}

export function issueFromMessage(source: IssueSource, text: string) {
  setDraft({ source, text: text.trim() });
}

export function MessageIssueDialog(props: Props) {
  createEffect(() => { if (!view.signedIn) setDraft(undefined); });
  return <Show keyed when={draft()}>{initial => {
    const close = () => { if (draft() === initial) setDraft(undefined); };
    if ("target" in initial) return <CreateIssue request={props.actions().projectRequest} notify={props.actions().notify}
      target={initial.target} initial={{}} originRoute={initial.originRoute} close={close} />;
    const { source, text } = initial;
    const title = singleLineIssueText(text.split("\n", 1)[0]!.replace(/^#{1,6}\s+/, "")).slice(0, 160);
    const current = () => draft() === initial && view.signedIn && view.inventorySessions.some(item =>
      item.id === source.id && item.generation === source.generation && item.machineId === source.machineId && item.cwd === source.cwd);
    return <CreateIssue request={props.actions().projectRequest} notify={props.actions().notify} target={source} current={current}
      initial={{ status: "Todo", title, description: text === title ? "" : text }}
      close={close} />;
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
  const [loaded, setLoaded] = createSignal<{ source: IssueSource; project?: Project } | undefined>(undefined, {
    equals: (a, b) => a?.source === b?.source && a?.project === b?.project,
  });
  const [failed, setFailed] = createSignal(false);
  const [retry, setRetry] = createSignal(0);
  createEffect(() => {
    const session = source();
    if (!session) {
      setFailed(false);
      if (!view.signedIn) setLoaded(undefined);
      else setLoaded(previous => previous && { source: previous.source });
      return;
    }
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    const request = props.actions().projectRequest;
    const key = projectKey(session.machineId, session.cwd);
    let lastRead = Promise.resolve();
    let queued = false;
    const read = async () => {
      queued = false;
      if (controller.signal.aborted) return;
      try {
        const result = await request(session, undefined, controller.signal);
        if (!controller.signal.aborted && !queued) setLoaded({ source: session, project: request.cached(key) ?? result });
      } catch {
        if (!controller.signal.aborted && !queued) setFailed(true);
      }
    };
    createEffect(() => {
      retry();
      view.projectRefresh;
      setFailed(false);
      // Project cache entries do not identify the inspected session generation.
      setLoaded(previous => previous && sameSource(previous.source, session)
        ? { source: session, project: request.cached(key) ?? previous.project } : undefined);
      // Share one follow-up read across notifications for this exact session.
      if (queued) return;
      queued = true;
      lastRead = lastRead.then(read);
    });
  });
  const issues = createMemo<IssueLink[]>(previous => {
    const current = loaded();
    if (!current || current.source !== source()) return [];
    const session = current.source;
    const links: IssueLink[] = [];
    for (const issue of current.project?.plan?.issues ?? []) {
      if (!issue.sessionIds.includes(session.id)) continue;
      const row = previous[links.length];
      links.push(row?.session === session && row.id === issue.id && row.title === issue.title
        ? row : { session, id: issue.id, title: issue.title });
    }
    return links;
  }, []);
  return <Show when={issues().length || failed()}>
    <div><dt>Issues</dt><dd>
      <For each={issues()}>{({ session, id, title }) =>
        <Button class="button text-button compact session-issue" onClick={() => {
          if (source() !== session) return;
          closeDialog("inspector-dialog");
          props.actions().openProject(projectKey(session.machineId, session.cwd), id);
        }}>{issueKey(session, id)} {title}</Button>
      }</For>
      <Show when={failed()}><Button class="button text-button compact" onClick={() => setRetry(value => value + 1)}>Retry issues</Button></Show>
    </dd></div>
  </Show>;
}
