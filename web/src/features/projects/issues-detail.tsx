import { For, Show, createMemo, createSignal, onCleanup } from "solid-js";
import { issueKey, issueRelations, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { guardHistory } from "../../app/state.ts";
import { SearchSelectControl, SelectControl } from "../../components/select-control.tsx";
import { IssueDescription, IssueMenus, IssueStatusIcon } from "./issues-fields.tsx";
import { IssueDiscussion } from "./issues-discussion.tsx";
import { dependents, recordActivity, removeIssue, updateIssue } from "./issues-model.ts";
import { TargetDate } from "./plan-facts.tsx";
import { PlanDialog } from "./plan-section.tsx";
import type { PlanningProps } from "./plan.ts";

interface DetailProps {
  planning: PlanningProps;
  initial?: ProjectIssue;
  id?: number;
  full: boolean;
  close(): void;
  addChild(id: number): void;
}

const fields = {
  title: "title", description: "description", images: "images", labels: "labels", status: "status", priority: "priority",
  parentId: "parent", milestoneId: "milestone", dueDate: "due date", relations: "relations",
};
type IssueEdit = Partial<Pick<ProjectIssue, keyof typeof fields>>;
const names = Object.keys(fields) as (keyof typeof fields)[];

export function IssueDetail(props: DetailProps) {
  // An external selection can arrive before the cached project contains the issue.
  const seed = createMemo<ProjectIssue | undefined>(previous =>
    previous ?? props.initial ?? props.planning.plan.issues.find(item => item.id === props.id));
  return <Show keyed when={seed()} fallback={
    <PlanDialog drawer id="project-issue-dialog" title="Issue" focus="missing-issue" close={props.close} closeLabel="Back to issues">
      <p id="missing-issue" tabIndex={-1} class="project-empty">This issue is no longer available.</p>
    </PlanDialog>
  }>
    {initial => <IssueEditor {...props} initial={initial} />}
  </Show>;
}

function IssueEditor(props: DetailProps & { initial: ProjectIssue }) {
  const p = props.planning;
  const adding = props.id === undefined;
  const saved = createMemo(() => p.plan.issues.find(item => item.id === props.id));
  const initial = props.initial;
  const [draft, setDraft] = createSignal<IssueEdit>({});
  const [labelText, setLabelText] = createSignal("");
  const [comment, setComment] = createSignal("");
  const [confirm, setConfirm] = createSignal<"delete" | { discard(): void }>();
  const [saving, setSaving] = createSignal(false);
  const [preparing, setPreparing] = createSignal(false);
  let imagePicker!: HTMLInputElement;
  let base = initial;
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const source = () => saved() ?? initial;
  const value = createMemo(() => ({ ...source(), ...draft(), id: adding ? p.plan.nextIssue : initial.id }));
  const key = (id: number) => issueKey(p.project, id);
  const children = createMemo(() => adding ? [] : p.plan.issues.filter(item => item.parentId === initial.id));
  const parent = () => p.plan.issues.find(item => item.id === value().parentId);
  const inherited = () => p.plan.milestones.find(item => item.id === parent()?.milestoneId);
  const parents = createMemo(() => p.plan.issues.filter(item => !item.parentId && item.id !== value().id)
    .map(item => ({ value: String(item.id), label: `${key(item.id)} · ${item.title}` })));
  const labels = createMemo(() => [...new Set([...value().labels, ...labelText().split(",").map(s => s.trim()).filter(Boolean)])]);
  const labelError = () => labels().length > 20 ? "Use at most 20 labels." :
    labels().some(label => label.length > 40) ? "Labels must be 40 characters or shorter." : "";
  const changed = createMemo(() => names.filter(name =>
    JSON.stringify(name === "labels" ? labels() : value()[name]) !== JSON.stringify(source()[name])));
  const dirty = () => !!changed().length || !!comment().trim() || preparing();
  onCleanup(guardHistory(() => !saving() && (!dirty() || window.confirm("Discard unsaved issue changes?"))));
  const stale = () => !adding && !saving() && (!saved() || changed().some(name =>
    JSON.stringify(base[name]) !== JSON.stringify(source()[name])));
  const disabled = () => saving() || (!adding && p.disabled);
  const canSave = () => !p.disabled && !saving() && !preparing() && !stale() && !labelError() && !!value().title.trim() &&
    (adding ? !p.saving : changed().length > 0);
  function edit(patch: IssueEdit) {
    if (!changed().length) base = source();
    setDraft(current => ({ ...current, ...patch }));
  }
  function reset() {
    setDraft({});
    setLabelText("");
    base = source();
  }
  function leave(action: () => void) {
    if (saving()) return;
    if (dirty()) setConfirm({ discard: action });
    else action();
  }
  const open = (id: number) => leave(() => {
    if (adding && id === p.issueId) props.close();
    else p.openIssue(id);
  });
  function back() {
    if (confirm()) setConfirm(undefined);
    else leave(props.close);
  }

  async function save() {
    if (!canSave()) return;
    const next = { ...value(), title: value().title.trim(), labels: labels() };
    const note = changed().map(name => name === "status" || name === "priority"
      ? `${name} to ${next[name]}` : fields[name]).join(", ");
    const issue = recordActivity(next, adding ? "Created issue" : `Updated ${note}`);
    const plan = adding ? { ...p.plan, nextIssue: next.id + 1, issues: [...p.plan.issues, issue] } : updateIssue(p.plan, issue);
    setSaving(true);
    const ok = await p.save(plan);
    if (disposed) return;
    if (ok) {
      if (adding) props.close();
      else reset();
    }
    setSaving(false);
  }
  async function accept() {
    const action = confirm();
    if (!action || disabled()) return;
    if (action !== "delete") { action.discard(); return; }
    setSaving(true);
    const ok = await p.save(removeIssue(p.plan, initial.id, key(initial.id)));
    if (disposed) return;
    setSaving(false);
    if (ok) props.close();
  }

  const heading = adding ? (initial.parentId ? "New sub-issue" : "New issue") : key(initial.id);
  return <PlanDialog drawer id="project-issue-dialog" title={heading} focus={adding ? "issue-title" : "issue-detail"}
    closeLabel={adding ? `Close ${heading}` : "Back to issues"} close={back}
    actions={<Show when={!confirm()}>
      <Show when={adding || changed().length}>
        <Button class="button primary" aria-label={adding ? "Create issue" : "Save issue"}
          disabled={!canSave()} onClick={() => void save()}>{adding ? "Create" : "Save"}</Button>
      </Show>
      <Button class="button icon-button" aria-label="Add issue images" title="Add images"
        disabled={disabled() || preparing()} onClick={() => imagePicker.click()}><Icon name="image" /></Button>
      <Show when={!adding}>
        <Button class="button icon-button issue-danger" title="Delete issue" aria-label="Delete issue"
          disabled={disabled() || !saved()} onClick={() => setConfirm("delete")}><Icon name="trash" /></Button>
      </Show>
    </Show>}>
    <div class="issue-detail" id="issue-detail" tabIndex={-1} data-issue-id={value().id}
      onKeyDown={event => {
        if (event.defaultPrevented || event.isComposing || !event.currentTarget.contains(event.target) ||
            event.target.closest("[aria-expanded=true]")) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && !confirm()) {
          event.preventDefault();
          void save();
        }
      }}>
      <Show when={confirm()}>{action =>
        <div class="issue-confirm" role="alert">
          <span>{action() === "delete"
            ? `Delete ${key(initial.id)}?${children().length ? " Sub-issues will be kept." : ""}`
            : "Discard unsaved edits?"}</span>
          <Button class="button text-button" ref={el => queueMicrotask(() => el.focus())} disabled={saving()}
            onClick={() => setConfirm(undefined)}>Cancel</Button>
          <Button class="button issue-danger" disabled={disabled()} onClick={() => void accept()}>
            {action() === "delete" ? "Delete" : "Discard"}
          </Button>
        </div>
      }</Show>
      <div inert={!!confirm()} classList={{ "issue-draft": adding }}>
        <textarea class="editor-title" id="issue-title" aria-label="Issue title" placeholder="Issue title"
          rows={1} autocomplete="off" maxLength={160} value={value().title} readOnly={disabled()}
          onInput={event => edit({ title: event.currentTarget.value.replace(/\n/g, " ") })}
          onKeyDown={event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void save(); } }} />
        <Show when={stale()}>
          <div class="project-problem" role="alert">
            {saved() ? "This issue changed. Copy your edits before reloading." : "This issue was deleted."}
            <Show when={saved()}><Button class="button text-button" onClick={reset}>Reload issue</Button></Show>
          </div>
        </Show>
        <IssueDescription pickerRef={el => { imagePicker = el; }} value={value().description} disabled={disabled()} change={description => edit({ description })}
          images={value().images} changeImages={images => edit({ images })} preparing={preparing()} setPreparing={setPreparing} />
        <div class="issue-properties">
          <IssueMenus issue={value()} disabled={disabled()} change={edit} />
          <div class="issue-property">
            <span>Due date</span>
            <TargetDate id="issue-due-date" label="Due date" placeholder="Set date" value={value().dueDate} disabled={disabled()}
              change={date => edit({ dueDate: date || undefined })} />
          </div>
          <Show when={p.plan.milestones.length}>
            <div class="issue-property">
              <span>Milestone</span>
              <div class="issue-reference">
                <Icon name="milestone" />
                <SelectControl id="issue-milestone" label="Issue milestone" clearable disabled={disabled()}
                  placeholder={inherited() ? `Inherited: ${inherited()!.title}` : "None"} value={value().milestoneId}
                  options={p.plan.milestones.map(item => ({ value: item.id, label: item.title }))}
                  onChange={milestoneId => edit({ milestoneId })} />
              </div>
            </div>
          </Show>
          <Show when={!children().length && parents().length}>
            <div class="issue-property">
              <span>Parent</span>
              <div class="issue-reference">
                <Icon name="fork" />
                <SelectControl id="issue-parent" label="Parent issue" placeholder="None" value={value().parentId?.toString()}
                  clearable disabled={disabled()} options={parents()} onChange={id => edit({ parentId: id ? Number(id) : undefined })} />
                <Show when={parent()}>{item =>
                  <Button class="button icon-button" title="Open parent issue" aria-label="Open parent issue"
                    onClick={() => open(item().id)}><Icon name="arrow-up" /></Button>
                }</Show>
              </div>
            </div>
          </Show>
        </div>
        <div class="issue-property">
          <span>Labels</span>
          <div class="issue-labels">
            <For each={value().labels}>{label =>
              <Button class="project-inline" disabled={disabled()} aria-label={`Remove label ${label}`}
                onClick={() => edit({ labels: value().labels.filter(item => item !== label) })}>{label}<Icon name="close" /></Button>
            }</For>
            <label class="project-inline">
              <Icon name="tag" />
              <input id="issue-labels" class="inline-text" autocomplete="off" aria-label="Issue labels" placeholder="Add labels" title="Separate labels with commas"
                maxLength={840} value={labelText()} readOnly={disabled()} aria-invalid={!!labelError()}
                onInput={event => { if (!changed().length) base = source(); setLabelText(event.currentTarget.value); }}
                onKeyDown={event => {
                  if (event.key !== "Enter" || event.isComposing || labelError()) return;
                  event.preventDefault();
                  edit({ labels: labels() });
                  setLabelText("");
                }} />
            </label>
          </div>
        </div>
        <Show when={labelError()}><p class="project-problem" role="alert">{labelError()}</p></Show>
        <IssueRelations planning={p} issue={value()} adding={adding} disabled={disabled()} open={open} change={edit} />
        <Show when={!adding}>
          <Show when={!value().parentId}>
            <div class="issue-property">
              <span>Sub-issues</span>
              <div>
                <For each={children()}>{item =>
                  <Button class="project-inline issue-link" aria-label={`Open issue ${item.title}`} onClick={() => open(item.id)}>
                    <IssueStatusIcon status={item.status} /><span class="issue-key">{key(item.id)}</span><span>{item.title}</span>
                  </Button>
                }</For>
                <Button class="project-inline issue-add" aria-label="Add sub-issue" disabled={disabled() || props.full || !saved() || !!saved()?.parentId}
                  onClick={() => leave(() => props.addChild(initial.id))}><Icon name="plus" />Add</Button>
              </div>
            </div>
          </Show>
          <Show when={saved()}>{item =>
            <IssueDiscussion planning={p} issue={item()} comment={comment()} setComment={setComment}
              leave={leave} dirty={dirty()} />
          }</Show>
        </Show>
      </div>
    </div>
  </PlanDialog>;
}

function IssueRelations(props: {
  planning: PlanningProps; issue: ProjectIssue; adding: boolean; disabled: boolean; open(id: number): void; change(patch: IssueEdit): void;
}) {
  const p = props.planning;
  const [expanded, setExpanded] = createSignal(!props.adding);
  const [kind, setKind] = createSignal<typeof issueRelations[number]>("Blocked by");
  const id = createMemo(() => props.issue.id);
  const relations = createMemo(() => props.issue.relations);
  const title = (id: number) => `${issueKey(p.project, id)} · ${p.plan.issues.find(item => item.id === id)?.title ?? ""}`;
  const targets = createMemo(() => {
    const excluded = kind() === "Blocked by" ? dependents(p.plan.issues, id()) : new Set([id()]);
    for (const link of relations()) excluded.add(link.issueId);
    return p.plan.issues.filter(item => !excluded.has(item.id)).map(item =>
      ({ value: String(item.id), label: `${issueKey(p.project, item.id)} · ${item.title}` }));
  });
  const incoming = createMemo(() => p.plan.issues.flatMap(item => item.relations.filter(link =>
    link.issueId === id()).map(link => ({ id: item.id, type: link.type === "Blocked by" ? "Blocks" : link.type }))));
  return <Show when={p.plan.issues.some(item => item.id !== id())}>
    <Show when={expanded()} fallback={
      <Button class="project-inline issue-add-relation" onClick={() => setExpanded(true)}><Icon name="link" />Link issue</Button>
    }><div class="issue-property">
      <span>Relations</span>
      <div class="issue-relations">
        <div class="issue-select-pair">
          <SelectControl id="issue-relation-type" label="Relation type" value={kind()} disabled={props.disabled}
            options={issueRelations.map(type => ({ value: type, label: type }))}
            onChange={value => setKind(issueRelations.find(type => type === value) ?? kind())} />
          <SearchSelectControl id="issue-relation" label="Related issue" placeholder="Link issue…" value={undefined}
            disabled={props.disabled || !targets().length || props.issue.relations.length >= 64} options={targets()}
            onChange={id => props.change({ relations: [...props.issue.relations, { type: kind(), issueId: Number(id) }] })} />
        </div>
        <For each={props.issue.relations}>{link =>
          <div class="issue-link-row">
            <Button class="project-inline issue-link" onClick={() => props.open(link.issueId)}>
              <span class="muted">{link.type}</span><span>{title(link.issueId)}</span>
            </Button>
            <Button class="button icon-button" aria-label={`Remove relation to ${issueKey(p.project, link.issueId)}`}
              disabled={props.disabled} onClick={() => props.change({ relations: props.issue.relations.filter(item => item !== link) })}>
              <Icon name="close" />
            </Button>
          </div>
        }</For>
        <For each={incoming()}>{link =>
          <Button class="project-inline issue-link" onClick={() => props.open(link.id)}>
            <span class="muted">{link.type}</span><span>{title(link.id)}</span>
          </Button>
        }</For>
      </div>
    </div></Show>
  </Show>;
}
