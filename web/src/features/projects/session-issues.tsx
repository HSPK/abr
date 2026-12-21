import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { emptyProjectPlan, issueKey, projectPlanSchema, type Project, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { closeDialog, onDialogClose, openDialog, view } from "../../app/state.ts";
import { Button, Modal } from "../../components/index.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";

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
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal("");
    const [title, setTitle] = createSignal(text.split("\n", 1)[0]!.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 160));
    const [description, setDescription] = createSignal(text === title() ? "" : text);
    const current = () => draft() === initial && view.signedIn && view.inventorySessions.some(item =>
      item.id === source.id && item.generation === source.generation && item.machineId === source.machineId && item.cwd === source.cwd);
    async function create() {
      if (!current() || busy() || !title().trim()) return;
      setBusy(true);
      setError("");
      try {
        const request = props.actions().projectRequest;
        const project = await request(source);
        if (!current()) return;
        const plan = project.plan ?? emptyProjectPlan();
        const id = plan.nextIssue;
        const next = projectPlanSchema.safeParse({ ...plan, nextIssue: id + 1, issues: [...plan.issues, {
          id, title: title(), description: description(), status: "Todo", priority: "None",
          labels: [], relations: [], sessionIds: [source.id],
          activity: [{ at: new Date().toISOString(), kind: "change", text: "Created from a session message" }],
        }] });
        if (!next.success) { setError(next.error.issues[0]!.message); return; }
        await request(source, { ...project, plan: next.data });
        if (draft() === initial) closeDialog(dialog);
      } catch (reason) {
        setError(reason instanceof RequestFailure && reason.status === 409
          ? "Project changed elsewhere. Try again to use the latest revision." : failureMessage(reason));
      } finally { setBusy(false); }
    }
    return <Modal id={dialog} class="confirmation-dialog" title="Create issue" initialFocus="message-issue-title"
      onRequestClose={() => { if (!busy()) closeDialog(dialog); }}>
      <form class="annotation-form message-issue-form" autocomplete="off" onSubmit={event => { event.preventDefault(); void create(); }}>
        <input id="message-issue-title" aria-label="Issue title" maxLength={160} required value={title()}
          disabled={busy()} onInput={event => setTitle(event.currentTarget.value)} />
        <textarea aria-label="Issue description" placeholder="Description" value={description()} maxLength={32768}
          disabled={busy()} onInput={event => setDescription(event.currentTarget.value)} />
        <Show when={!current() || description().length > 32768 || error()}>
          <p class="project-problem" role="alert">{!current() ? "The source session changed." :
            description().length > 32768 ? "Shorten the description to 32,768 characters." : error()}</p>
        </Show>
        <div class="dialog-actions"><Button type="submit" class="button primary"
          disabled={!current() || busy() || !title().trim() || description().length > 32768}>Create</Button></div>
      </form>
    </Modal>;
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
