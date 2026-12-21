import { For, Show, batch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { emptyProjectPlan, issueKey, projectPlanSchema, type Project, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { closeDialog, guardHistory, openDialog, view } from "../../app/state.ts";
import { Button, Icon, Modal } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { projectFolderName } from "../../domain/project-groups.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import type { ProjectRequest } from "./client.ts";
import { IssueRelations } from "./issues-detail.tsx";
import { IssueDescription, IssueMenus } from "./issues-fields.tsx";
import { recordActivity } from "./issues-model.ts";
import { TargetDate } from "./plan-facts.tsx";
import type { PlanningProps } from "./plan.ts";
import "./issue-create.css";

const key = (target: ProjectTarget) => projectKey(target.machineId, target.cwd);

export function CreateIssue(props: {
  target: ProjectTarget;
  initial: Partial<ProjectIssue>;
  planning?: PlanningProps;
  request: ProjectRequest;
  current?(): boolean;
  close(): void;
}) {
  const dialog = props.planning ? "project-issue-dialog" : "message-issue-dialog";
  const heading = props.initial.parentId ? "New sub-issue" : "New issue";
  const origin = key(props.target);
  const [destination, setDestination] = createSignal(origin);
  const local = () => destination() === origin ? props.planning : undefined;
  const projects = createMemo(() => {
    const result = new Map<string, ProjectTarget & { label: string; detail: string }>();
    for (const row of view.inventorySessions) {
      if (!row.cwd || result.has(key(row))) continue;
      result.set(key(row), { machineId: row.machineId, cwd: row.cwd,
        label: row.projectAlias || projectFolderName(row.cwd), detail: `${row.machineName} · ${row.cwd}` });
    }
    return result;
  });
  const sessions = createMemo(() => view.inventorySessions.filter(row => key(row) === destination()));
  const [loaded, setLoaded] = createSignal<Project>();
  const [error, setError] = createSignal("");
  const [retry, setRetry] = createSignal(0);
  const project = () => local()?.project ?? (loaded() && key(loaded()!) === destination() ? loaded() : undefined);
  const empty = emptyProjectPlan();
  const plan = () => project()?.plan ?? empty;
  const [expanded, setExpanded] = createSignal(false);
  const [more, setMore] = createSignal(false);
  const [repeat, setRepeat] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [preparing, setPreparing] = createSignal(false);
  const [discard, setDiscard] = createSignal(false);
  const [labelText, setLabelText] = createSignal("");
  const [draft, setDraft] = createSignal<ProjectIssue>({
    id: 0, title: "", description: "", status: "Todo", priority: "None", labels: [], sessionIds: [],
    relations: [], activity: [], ...props.initial,
  });
  let initial = draft();
  let title!: HTMLTextAreaElement;
  let picker!: HTMLInputElement;
  let disposed = false;
  onMount(() => openDialog(dialog));
  onCleanup(() => { disposed = true; closeDialog(dialog); });
  createEffect(on([destination, retry], ([id]) => {
    setLoaded(undefined);
    setError("");
    if (id === origin && props.planning) return;
    const target = projects().get(id);
    if (!target) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    void props.request(target, undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setLoaded(result);
    }).catch(reason => { if (!controller.signal.aborted) setError(failureMessage(reason)); });
  }));
  const labels = createMemo(() => [...new Set([...draft().labels, ...labelText().split(",").map(s => s.trim()).filter(Boolean)])]);
  const suggestions = createMemo(() => [...new Set(plan().issues.flatMap(item => item.labels))].filter(label => !labels().includes(label)));
  const problem = () => {
    if (props.current && !props.current()) return "The source session changed.";
    if (!projects().has(destination())) return "This project is no longer available.";
    if (plan().issues.length >= 500 || plan().nextIssue >= 999999999) return "Issue limit reached.";
    if (labels().length > 20 || labels().some(label => label.length > 40)) return "Use up to 20 labels of at most 40 characters each.";
    if (draft().sessionIds.some(id => !sessions().some(row => row.id === id))) return "The linked session is no longer in this project.";
    return error();
  };
  const canCreate = () => project() && !saving() && !preparing() && !local()?.disabled && !local()?.saving &&
    !problem() && !!draft().title.trim() && draft().description.length <= 32768;
  const dirty = () => preparing() || !!labelText().trim() || JSON.stringify(initial) !== JSON.stringify(draft());
  onCleanup(guardHistory(() => !saving() && (!dirty() || window.confirm("Discard unsaved issue changes?"))));
  function close() {
    if (saving()) return;
    if (discard()) setDiscard(false);
    else if (dirty()) setDiscard(true);
    else props.close();
  }
  function edit(patch: Partial<ProjectIssue>) {
    setDraft(previous => ({ ...previous, ...patch }));
    if (project()) setError("");
  }
  function switchProject(id?: string) {
    if (!id || !projects().has(id) || saving()) return;
    batch(() => {
      setDestination(id);
      edit({ parentId: undefined, milestoneId: undefined, relations: [], sessionIds: [] });
    });
  }
  async function create() {
    const target = project();
    if (!target || !canCreate() || discard()) return;
    const id = plan().nextIssue;
    const issue = recordActivity({ ...draft(), id, title: draft().title.trim(), labels: labels() },
      props.current ? "Created from a session message" : "Created issue");
    const next = projectPlanSchema.safeParse({ ...plan(), nextIssue: id + 1, issues: [...plan().issues, issue] });
    if (!next.success) { setError(next.error.issues[0]!.message); return; }
    setSaving(true);
    try {
      const owner = local();
      if (owner) {
        if (!await owner.save(next.data)) return;
      } else {
        const saved = await props.request(target, { ...target, plan: next.data });
        if (disposed) return;
        setLoaded(saved);
      }
      if (disposed) return;
      if (!repeat() || next.data.issues.length >= 500) { props.close(); return; }
      initial = { ...issue, title: "", description: "", images: undefined, relations: [], activity: [] };
      setDraft(initial);
      setLabelText("");
      queueMicrotask(() => title.focus());
    } catch (reason) {
      setError(reason instanceof RequestFailure && reason.status === 409
        ? "Project changed elsewhere. Reload its properties before creating." : failureMessage(reason));
    } finally { setSaving(false); }
  }
  const parent = () => plan().issues.find(item => item.id === draft().parentId);
  const milestone = () => plan().milestones.find(item => item.id === (draft().milestoneId ?? parent()?.milestoneId));
  return <Modal id={dialog} title={heading} class={`plan-dialog issue-create${expanded() ? " is-expanded" : ""}`}
    initialFocus="issue-title" onRequestClose={close} header={<>
      <div class="issue-reference">
        <Icon name="cube" />
        <SelectControl id="issue-project" label="Issue project" sameWidth={false} value={destination()}
          disabled={discard() || saving() || !!props.current || !!props.initial.parentId}
          options={[...projects()].map(([value, row]) => ({ value, label: row.label, detail: row.detail }))}
          onChange={switchProject} />
      </div>
      <Icon name="chevron" />
      <span class="issue-create-heading">{heading}</span>
    </>}
    actions={<Button class="button icon-button issue-expand" aria-label={expanded() ? "Collapse editor" : "Expand editor"}
      onClick={() => setExpanded(!expanded())}><Icon name={expanded() ? "shrink" : "expand"} /></Button>}>
    <div class="issue-detail issue-draft" inert={discard()} onKeyDown={event => {
      if (event.isComposing || event.defaultPrevented || event.target.closest("[aria-expanded=true]")) return;
      if ((event.ctrlKey || event.metaKey) && ["Enter", "s"].includes(event.key)) { event.preventDefault(); void create(); }
    }}>
      <textarea class="editor-title" ref={title} id="issue-title" aria-label="Issue title" placeholder="Issue title"
        rows={1} maxLength={160} autocomplete="off" readOnly={saving()} value={draft().title}
        onInput={event => edit({ title: event.currentTarget.value.replace(/\n/g, " ") })}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void create(); }
        }} />
      <IssueDescription pickerRef={el => { picker = el; }} value={draft().description} disabled={saving()}
        change={description => edit({ description })} images={draft().images} changeImages={images => edit({ images })}
        preparing={preparing()} setPreparing={setPreparing} />
      <div class="issue-chips">
        <IssueMenus issue={draft()} disabled={saving()} change={edit} />
        <div class="issue-reference">
          <Icon name="messages" />
          <SelectControl id="issue-session" label="Link session" placeholder="Session" sameWidth={false} clearable
            value={draft().sessionIds[0]} disabled={saving() || !!props.current}
            options={sessions().map(row => ({ value: row.id, label: row.title, detail: row.status }))}
            onChange={id => edit({ sessionIds: id ? [id] : [] })} />
        </div>
        <For each={draft().labels}>{label =>
          <Button class="project-inline" aria-label={`Remove label ${label}`} disabled={saving()}
            onClick={() => edit({ labels: draft().labels.filter(item => item !== label) })}>
            <span>{label}</span><Icon name="close" />
          </Button>
        }</For>
        <label class="project-inline create-label">
          <Icon name="tag" />
          <input id="issue-labels" class="inline-text" aria-label="Issue labels" placeholder="Labels" autocomplete="off"
            list="project-labels" maxLength={840} readOnly={saving()} value={labelText()} onInput={e => setLabelText(e.currentTarget.value)}
            onKeyDown={e => {
              if (e.key !== "Enter" || e.isComposing) return;
              e.preventDefault();
              edit({ labels: labels() });
              setLabelText("");
            }} />
          <datalist id="project-labels"><For each={suggestions()}>{label => <option value={label} />}</For></datalist>
        </label>
        <Show when={plan().milestones.length}>
          <div class="issue-reference">
            <Icon name="milestone" />
            <SelectControl id="issue-milestone" label="Issue milestone" sameWidth={false} clearable disabled={saving()}
              placeholder={milestone() && !draft().milestoneId ? `Inherited: ${milestone()!.title}` : "Milestone"}
              value={draft().milestoneId} options={plan().milestones.map(item => ({ value: item.id, label: item.title }))}
              onChange={milestoneId => edit({ milestoneId })} />
          </div>
        </Show>
        <Show when={more() || draft().dueDate}>
          <TargetDate id="issue-due-date" label="Due date" placeholder="Due date" value={draft().dueDate} disabled={saving()}
            change={date => edit({ dueDate: date || undefined })} />
        </Show>
        <Show when={plan().issues.length && (more() || parent())}>
          <div class="issue-reference">
            <Icon name="fork" />
            <SelectControl id="issue-parent" label="Parent issue" placeholder="Parent" sameWidth={false} clearable disabled={saving()}
              value={draft().parentId?.toString()} options={plan().issues.filter(item => !item.parentId).map(item =>
                ({ value: String(item.id), label: `${issueKey(project()!, item.id)} · ${item.title}` }))}
              onChange={id => edit({ parentId: id ? Number(id) : undefined })} />
          </div>
        </Show>
        <Button class="button icon-button" aria-label="More properties" aria-expanded={more()} onClick={() => setMore(!more())}>
          <Icon name="ellipsis" />
        </Button>
      </div>
      <Show when={project() && (more() || draft().relations.length)}>
        <IssueRelations planning={{ get plan() { return plan(); }, get project() { return project()!; } }}
          issue={draft()} disabled={saving()} change={edit} />
      </Show>
      <Show when={problem()}><p class="project-problem" role="alert">{problem()}
        <Show when={error() && !local()}><Button class="button text-button" onClick={() => setRetry(n => n + 1)}>Reload properties</Button></Show>
      </p></Show>
    </div>
    <footer class="issue-create-footer">
      <Show when={!discard()} fallback={<div class="issue-confirm" role="alert">
        <span>Discard unsaved edits?</span>
        <Button class="button text-button" ref={el => queueMicrotask(() => el.focus())} onClick={() => setDiscard(false)}>Cancel</Button>
        <Button class="button danger" onClick={props.close}>Discard</Button>
      </div>}>
        <Button class="button icon-button" aria-label="Add issue images" title="Add images" disabled={saving() || preparing()}
          onClick={() => picker.click()}><Icon name="paperclip" /></Button>
        <label><input type="checkbox" role="switch" checked={repeat()} disabled={saving()}
          onChange={e => setRepeat(e.currentTarget.checked)} />Create more</label>
        <Button class="button primary" disabled={!canCreate()} onClick={() => void create()}>Create issue</Button>
      </Show>
    </footer>
  </Modal>;
}
