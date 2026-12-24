import { Show, batch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import { createStore, unwrap } from "solid-js/store";
import { Dialog } from "@kobalte/core/dialog";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { effectiveMilestone, emptyProjectPlan, issueKey, projectPlanSchema, type Project, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { closeDialog, dialogOpen, guardHistory, openDialog, view } from "../../app/state.ts";
import { Button, Icon, Modal } from "../../components/index.ts";
import { Picker } from "../../components/select-control.tsx";
import { sortByHistory } from "../../domain/session-recency.ts";
import { projectChoices } from "../sessions/project-choices.tsx";
import { sessionChoice } from "../sessions/session-choice.tsx";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { resolveId } from "../../shared/short-id.ts";
import { issueChoice, IssueDescription, IssueLabelChips, IssueLabelInput, IssueMenus, IssueMilestone, parentChoices, readIssueTitle } from "./issues-fields.tsx";
import { IssueMore, type IssueDraft } from "./issue-more.tsx";
import { issueIndex, recordActivity } from "./issues-model.ts";
import type { PlanningProps } from "./plan.ts";
import "./issue-create.css";

const key = (target: ProjectTarget) => projectKey(target.machineId, target.cwd);

export function IssueConfirmation(props: {
  id: string; title: string; description: string; action: string;
  busy?: boolean; disabled?: boolean; confirm(): void; cancel(): void;
}) {
  onCleanup(() => closeDialog(props.id));
  const cancel = () => { if (!props.busy) props.cancel(); };
  return <Modal id={props.id} class="issue-discard" title={props.title} hideCloseButton
    initialFocus={`${props.id}-cancel`} onRequestClose={cancel}>
    <Dialog.Description>{props.description}</Dialog.Description>
    <footer>
      <Button class="button issue-danger" disabled={props.busy || props.disabled} onClick={props.confirm}>{props.action}</Button>
      <Button id={`${props.id}-cancel`} class="button secondary" disabled={props.busy} onClick={cancel}>Cancel</Button>
    </footer>
  </Modal>;
}

export function CreateIssue(props: {
  target: ProjectTarget;
  initial: Partial<ProjectIssue>;
  originRoute?: string;
  planning?: PlanningProps;
  request: PlanningProps["request"];
  notify?(message: string): void;
  current?(): boolean;
  inline?(canLeave: () => boolean): void;
  close(): void;
}) {
  const inline = !!props.inline;
  const prefix = inline ? "sub-issue" : !props.planning && !props.current ? "sidebar-issue" : "issue";
  const dialog = props.planning ? "project-issue-dialog" : "message-issue-dialog";
  const heading = inline ? "New sub-issue" : "New issue";
  const origin = key(props.target);
  const [destination, setDestination] = createSignal(origin);
  const local = () => destination() === origin ? props.planning : undefined;
  const [projectOpen, setProjectOpen] = createSignal(false);
  const [sessionOpen, setSessionOpen] = createSignal(false);
  const [parentOpen, setParentOpen] = createSignal(false);
  // Switching validates the destination before publishing it. Reuse that lookup until inventory changes.
  let lookup: { revision: number; id: string; index: number } | undefined;
  function findProject(id: string) {
    const revision = view.inventoryRevision;
    const rows = view.inventorySessions;
    if (lookup?.revision !== revision || lookup.id !== id) {
      const index = unwrap(rows).findIndex(row => row.cwd && key(row) === id);
      lookup = { revision, id, index };
    }
    return lookup.index < 0 ? undefined : rows[lookup.index];
  }
  const destinationProject = createMemo(() => findProject(destination()));
  const projects = createMemo(() => {
    if (projectOpen()) return projectChoices(view.inventorySessions);
    const current = destinationProject();
    return current && !inline ? projectChoices([current]) : [];
  });
  const [loaded, setLoaded] = createSignal<Project>();
  const [error, setError] = createSignal("");
  const [retry, setRetry] = createSignal(0);
  const project = createMemo(() => {
    const target = local()?.project ?? loaded();
    return target && key(target) === destination() ? target : undefined;
  });
  const empty = emptyProjectPlan();
  const plan = () => project()?.plan ?? empty;
  const issues = createMemo(() => project() ? local()?.plan.issues ?? plan().issues : empty.issues);
  const [expanded, setExpanded] = createSignal(false);
  const [repeat, setRepeat] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [preparing, setPreparing] = createSignal(false);
  const discardDialog = `${dialog}-discard`;
  const discard = () => view.dialogs[discardDialog];
  const [labelText, setLabelText] = createSignal("");
  let initial: IssueDraft = {
    id: 0, title: "", description: "", status: "Todo", priority: "None", labels: [], sessionIds: [],
    relations: [], activity: [], ...props.initial,
  };
  const [draft, setDraft] = createStore({ ...initial });
  let originRoute = props.originRoute;
  let title!: HTMLTextAreaElement;
  let picker!: HTMLInputElement;
  let disposed = false;
  onMount(() => {
    if (inline) title.focus();
    else openDialog(dialog);
  });
  onCleanup(() => {
    disposed = true;
    if (!inline) closeDialog(dialog);
  });
  createEffect(on([destination, retry], ([id]) => {
    setLoaded(undefined);
    setError("");
    if (id === origin && props.planning) return;
    const target = destinationProject();
    if (!target) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    void props.request(target, undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      batch(() => {
        if (originRoute && id === origin && result.plan) {
          const [, section, token] = originRoute.split("/");
          const index = issueIndex(result.plan.issues).byId;
          const issue = section === "i" ? index.get(Number(token)) : undefined;
          const context = {
            parentId: issue?.id,
            milestoneId: section === "m" && token ? resolveId(result.plan.milestones.map(item => item.id), token) : undefined,
          };
          initial = { ...initial, ...context };
          setDraft(context);
          originRoute = undefined;
        }
        setLoaded(result);
      });
    }).catch(reason => { if (!controller.signal.aborted) setError(failureMessage(reason)); });
  }));
  const labels = createMemo(() => {
    const values = new Set(draft.labels);
    for (const part of labelText().split(",")) {
      const label = part.trim();
      if (label) values.add(label);
    }
    return [...values];
  }, [], { equals: sameOrder });
  const sessions = createMemo(() => {
    const id = destination();
    if (sessionOpen()) return sortByHistory(view.inventorySessions.filter(row => key(row) === id)).map(sessionChoice);
    const selected = draft.sessionIds;
    if (!selected.length) return [];
    if (selected.length === 1) {
      const sessionId = selected[0];
      const session = view.inventorySessions.find(row => row.id === sessionId && key(row) === id);
      return session ? [sessionChoice(session)] : [];
    }
    const ids = new Set(selected);
    return view.inventorySessions.filter(row => ids.has(row.id) && key(row) === id).map(sessionChoice);
  });
  const missingSession = createMemo(() => draft.sessionIds.some(id => !sessions().some(row => row.value === id)));
  const sourceCurrent = createMemo(() => !props.current || props.current());
  const problem = createMemo(() => {
    if (!sourceCurrent()) return "The source session changed.";
    if (!destinationProject()) return "This project is no longer available.";
    if (labels().length > 20 || labels().some(label => label.length > 40)) return "Use up to 20 labels of at most 40 characters each.";
    if (missingSession()) return "The linked session is no longer in this project.";
    return error();
  });
  const editor = () => local() ?? props.request.planFor(destination());
  const canCreate = createMemo(() => project() && !saving() && !preparing() && !editor()?.disabled && !editor()?.saving &&
    !problem() && !!draft.title.trim() && draft.description.length <= 32768);
  function dirty() {
    if (preparing() || labelText().trim()) return true;
    const current = unwrap(draft);
    const fields = Object.keys({ ...initial, ...current }) as (keyof IssueDraft)[];
    return fields.some(field => {
      const before = initial[field], after = current[field];
      if (before === after) return false;
      return !Array.isArray(before) || !Array.isArray(after) || before.length !== after.length ||
        JSON.stringify(before) !== JSON.stringify(after);
    });
  }
  const canLeave = () => saving() ? !inline && !dialogOpen(dialog) : !dirty() || window.confirm("Discard unsaved issue changes?");
  props.inline?.(canLeave);
  onCleanup(guardHistory(canLeave));
  function close() {
    if (saving() || discard()) return;
    if (dirty()) openDialog(discardDialog);
    else props.close();
  }
  function cancelDiscard() {
    closeDialog(discardDialog);
    title.focus({ preventScroll: true });
  }
  function edit(patch: Partial<IssueDraft>) {
    setDraft(patch);
    if (project()) setError("");
  }
  function switchProject(id?: string) {
    if (!id || id === destination() || saving() || !findProject(id)) return;
    originRoute = undefined;
    batch(() => {
      setDestination(id);
      edit({ parentId: undefined, milestoneId: undefined, relations: [], sessionIds: [] });
    });
  }
  function appendIssue(target: Project) {
    const base = target.plan ?? empty;
    const id = base.nextIssue;
    // "Blocks" is the inverse of the stored dependency; commit both sides in one plan revision.
    const blocked = new Set<number>();
    const relations: ProjectIssue["relations"] = [];
    for (const { type, issueId } of draft.relations) {
      if (type === "Blocks") blocked.add(issueId);
      else relations.push({ type, issueId });
    }
    const issues = [...base.issues];
    for (let i = 0; blocked.size && i < issues.length; i++) {
      const item = issues[i];
      if (!blocked.delete(item.id)) continue;
      issues[i] = recordActivity({
        ...item, relations: [...item.relations, { type: "Blocked by", issueId: id }],
      }, `Blocked by ${issueKey(target, id)}`);
    }
    if (blocked.size) { setError("A linked issue no longer exists. Update its link before creating."); return; }
    const issue = recordActivity({ ...unwrap(draft), id, title: draft.title.trim(), labels: labels(), relations },
      props.current ? "Created from a session message" : "Created issue");
    issues.push(issue);
    const next = projectPlanSchema.safeParse({ ...base, nextIssue: id + 1, issues });
    if (!next.success) { setError(next.error.issues[0]!.message); return; }
    return { issue, plan: next.data };
  }
  async function submit(target: Project, retry = true): Promise<{ issue: ProjectIssue; saved: Project } | undefined> {
    const owner = editor();
    const base = owner?.project ?? target;
    const next = appendIssue(base);
    if (!next) return;
    try {
      if (owner) {
        if (!await owner.save(next.plan, "create")) return;
        return { issue: next.issue, saved: owner.project };
      }
      const saved = await props.request(base, { ...base, plan: next.plan });
      return { issue: next.issue, saved };
    } catch (reason) {
      // Only an explicit rejection is safe to retry. Rebuild both dependency
      // directions with the latest issue number, never replay the old plan.
      if (!retry || disposed || !(reason instanceof RequestFailure && reason.status === 409)) throw reason;
      const fresh = owner ? owner.project : await props.request(base);
      if (disposed || fresh.revision <= base.revision || !sourceCurrent() || missingSession()) throw reason;
      if (!local()) setLoaded(fresh);
      return submit(fresh, false);
    }
  }
  async function create() {
    const target = project();
    if (!target || !canCreate() || discard()) return;
    const finish = !repeat();
    const background = finish && !inline;
    const source = view.selectedId;
    const { page, projectId, projectRoute } = view;
    batch(() => {
      setSaving(true);
      // Hide the modal but retain its draft until the write is confirmed.
      if (background) closeDialog(dialog);
    });
    try {
      const result = await submit(target);
      if (disposed) return;
      if (!result) {
        if (background) openDialog(dialog);
        return;
      }
      const { issue, saved } = result;
      const open = background && view.page === page && view.projectId === projectId && view.projectRoute === projectRoute &&
        view.selectedId === source && sourceCurrent();
      if (finish) props.close();
      props.request.issueCreated(saved, issue.id, open);
      if (finish) return;
      initial = { ...issue, title: "", description: "", images: undefined, sessionIds: [], relations: [], activity: [] };
      batch(() => {
        if (!local()) setLoaded(saved);
        setDraft(initial);
        setLabelText("");
      });
      queueMicrotask(() => title.focus());
    } catch (reason) {
      const message = reason instanceof RequestFailure && reason.status === 409
        ? "Issue not created. Check the selected project, links and session, then try again." : failureMessage(reason);
      if (disposed || background && props.current && (view.selectedId !== source || !props.current())) {
        if (view.signedIn && !(reason instanceof RequestFailure && reason.kind === "cancelled")) props.notify?.(`Issue not saved. ${message}`);
        if (!disposed) props.close();
        return;
      }
      setError(message);
      if (background) openDialog(dialog);
    } finally { setSaving(false); }
  }
  const parent = createMemo(() => draft.parentId ? issueIndex(issues()).byId.get(draft.parentId) : undefined);
  const parents = createMemo(() => {
    const target = project() ?? props.target;
    if (parentOpen()) return parentChoices(target, issues());
    const selected = parent();
    return selected ? [issueChoice(target, selected)] : [];
  });
  const session = () =>
    <Picker id={`${prefix}-session`} label="Link session" icon={inline ? "unassigned" : "messages"}
      placeholder={inline ? "Assignee" : "Session"} search="Search sessions" clearable
      value={draft.sessionIds[0]} disabled={saving()} options={sessions()} onOpenChange={setSessionOpen}
      onChange={id => edit({ sessionIds: id ? [id] : [] })} />;
  const attach = () =>
    <Button class="button chip icon-button" aria-label={inline ? "Add sub-issue images" : "Add issue images"}
      disabled={saving() || preparing()} onClick={() => picker.click()}><Icon name="paperclip" /></Button>;
  const confirmDiscard = () =>
    <IssueConfirmation id={discardDialog} title="Discard unsaved edits?" action="Discard"
      description="You won't be able to recover these changes." confirm={props.close} cancel={cancelDiscard} />;
  const fields = () =>
    <div class="issue-detail issue-draft" inert={discard()} onKeyDown={event => {
      if (event.isComposing || event.defaultPrevented || event.target.closest("[aria-expanded=true]")) return;
      if ((event.ctrlKey || event.metaKey) && ["Enter", "s"].includes(event.key)) { event.preventDefault(); void create(); }
    }}>
      <textarea class="editor-title" ref={title} id={`${prefix}-title`} aria-label={inline ? "Sub-issue title" : "Issue title"} placeholder="Issue title"
        rows={1} maxLength={160} autocomplete="off" readOnly={saving()} value={draft.title}
        onInput={event => edit({ title: readIssueTitle(event.currentTarget) })}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void create(); }
        }} />
      <IssueDescription subIssue={inline} pickerRef={el => { picker = el; }} value={draft.description} disabled={saving()}
        change={edit} images={unwrap(draft.images)}
        preparing={preparing()} setPreparing={setPreparing} />
      <div class="issue-chips chip-group" aria-busy={!project() && !error()}>
        <IssueMenus issue={draft} disabled={saving()} change={edit} subIssue={inline} priorityPlaceholder={inline ? "Priority" : undefined} />
        <Picker id={`${prefix}-parent`} label="Parent issue" icon="fork" search="Search parent issues"
          value={parent()?.id.toString()} clearable disabled={inline || saving() || !project() || !issues().length}
          options={parents()} onOpenChange={setParentOpen} onChange={id => edit({ parentId: id ? Number(id) : undefined })} />
        <Show when={!inline || plan().milestones.length}>
          <IssueMilestone subIssue={inline} plan={plan()} value={draft.milestoneId} parentMilestoneId={effectiveMilestone(parent(), issueIndex(issues()).byId)}
            placeholder="Milestone" disabled={saving()} change={milestoneId => edit({ milestoneId })} />
        </Show>
        {inline && session()}
        <IssueLabelChips creating labels={draft.labels} disabled={saving()} change={labels => edit({ labels })} />
        <IssueLabelInput id={`${prefix}-labels`} creating subIssue={inline} issues={issues()} labels={draft.labels}
          value={labelText()} disabled={saving()} input={setLabelText} commit={() => batch(() => {
            edit({ labels: labels() });
            setLabelText("");
          })} />
        <IssueMore project={project() ?? props.target} issues={issues()} draft={draft}
          subIssue={inline} disabled={saving() || !project()} edit={edit} />
        {inline && <div class="sub-issue-actions">
          {attach()}
          <Button class="button text-button" disabled={saving()} onClick={close}>Cancel</Button>
          <Button class="button chip sub-issue-create" disabled={!canCreate()} onClick={() => void create()}>Create</Button>
        </div>}
      </div>
      <Show when={problem()}><p class="project-problem" role="alert">{problem()}
        <Show when={error() && !local()}><Button class="button text-button" onClick={() => setRetry(n => n + 1)}>Reload properties</Button></Show>
      </p></Show>
    </div>;
  if (inline) return <section class="issue-create sub-issue-draft" aria-label={heading}
    onCompositionStart={event => event.stopPropagation()} onCompositionEnd={event => event.stopPropagation()}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
          !event.currentTarget.contains(event.target) || event.target.closest("[aria-expanded=true]")) return;
      event.preventDefault();
      close();
    }}>
    {fields()}
    {confirmDiscard()}
  </section>;
  return <Modal id={dialog} title={heading} class={`plan-dialog issue-create${expanded() ? " is-expanded" : ""}`}
    initialFocus={`${prefix}-title`} onRequestClose={close} header={<>
      <Picker id="issue-project" label="Issue project" search="Search projects" value={destination()}
        disabled={discard() || saving() || !!props.current}
        options={projects()} onOpenChange={setProjectOpen} onChange={switchProject} />
      <Icon name="chevron" />
      <span class="issue-create-heading">{heading}</span>
    </>}
    actions={<Button class="button icon-button issue-expand" aria-label={expanded() ? "Collapse editor" : "Expand editor"}
      onClick={() => setExpanded(!expanded())}><Icon name={expanded() ? "shrink" : "expand"} /></Button>}>
    {fields()}
    <footer class="issue-create-footer">
      <div class="chip-group">{attach()}{session()}</div>
      <label><input type="checkbox" role="switch" checked={repeat()} disabled={saving()}
        onChange={e => setRepeat(e.currentTarget.checked)} />Create more</label>
      <Button class="button primary" disabled={!canCreate()} onClick={() => void create()}>Create issue</Button>
    </footer>
    {confirmDiscard()}
  </Modal>;
}
