import { For, Show, batch, children, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { issueKey, issueRelations, type ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { guardHistory } from "../../app/state.ts";
import { copyText } from "../../shared/clipboard.ts";
import { Picker, SearchSelectControl, SelectControl } from "../../components/select-control.tsx";
import { issueChoice, IssueDescription, IssueMenus, IssueMilestone, IssueStatusIcon } from "./issues-fields.tsx";
import { IssueDiscussion } from "./issues-discussion.tsx";
import { dependents, recordActivity, removeIssue, updateIssue } from "./issues-model.ts";
import { TargetDate } from "./plan-facts.tsx";
import { PlanDialog } from "./plan-section.tsx";
import type { PlanningProps } from "./plan.ts";

interface DetailProps {
  planning: PlanningProps;
  id: number;
  full: boolean;
  mount: HTMLElement;
  expanded: boolean;
  toggleExpanded(): void;
  close(): void;
  addChild(id: number): void;
}

const fields = {
  title: "title", description: "description", images: "images", labels: "labels", status: "status", priority: "priority",
  parentId: "parent", milestoneId: "milestone", dueDate: "due date", relations: "relations",
};
type IssueEdit = Partial<Pick<ProjectIssue, keyof typeof fields>>;
const names = Object.keys(fields) as (keyof typeof fields)[];

function different(a: IssueEdit[keyof IssueEdit], b: IssueEdit[keyof IssueEdit]) {
  if (a === b) return false;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return true;
  return a.some((item, index) => {
    const other = b[index];
    if (item === other) return false;
    if (typeof item === "string" || typeof other === "string") return true;
    if ("issueId" in item) return !("issueId" in other) || item.issueId !== other.issueId || item.type !== other.type;
    return "issueId" in other || item.mimeType !== other.mimeType || item.name !== other.name || item.data !== other.data;
  });
}

export function IssueDetail(props: DetailProps) {
  // An external selection can arrive before the cached project contains the issue.
  const seed = createMemo<ProjectIssue | undefined>(previous =>
    previous ?? props.planning.plan.issues.find(item => item.id === props.id));
  return <Show keyed when={seed()} fallback={
    <PlanDialog drawer id="project-issue-dialog" title="Issue" focus="missing-issue" close={props.close} closeLabel="Back to issues">
      <p id="missing-issue" tabIndex={-1} class="project-empty">This issue is no longer available.</p>
    </PlanDialog>
  }>
    {initial => <IssueEditor {...props} initial={initial} />}
  </Show>;
}

function CopyIssueId(props: { id: string }) {
  const [result, setResult] = createSignal("");
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  async function copy() {
    try {
      await copyText(props.id);
      setResult("Issue ID copied");
    } catch { setResult("Could not copy issue ID"); }
    clearTimeout(timer);
    timer = setTimeout(() => setResult(""), 1500);
  }
  return <Button class="button icon-button issue-copy-id" aria-label={result() || "Copy issue ID"} onClick={copy}>
    <Icon name={!result() ? "copy" : result() === "Issue ID copied" ? "check" : "close"} />
  </Button>;
}

function IssueSurface(props: {
  mount: HTMLElement; expanded: boolean; toggleExpanded(): void; title: string; close(): void;
  actions: JSX.Element; children: JSX.Element;
}) {
  // Keep the live formatted editor and its undo history when switching surfaces.
  const body = children(() => props.children);
  const actions = children(() => <><CopyIssueId id={props.title} />{props.actions}</>);
  const toggle = <Button class="button icon-button issue-expand" aria-label={props.expanded ? "Collapse editor" : "Expand editor"}
    title={props.expanded ? "Open in side panel" : "Open in full page"} onClick={props.toggleExpanded}>
    <Icon name={props.expanded ? "shrink" : "expand"} />
  </Button>;
  return <Show when={props.expanded} fallback={
    <PlanDialog drawer id="project-issue-dialog" title={props.title} focus="issue-detail" closeLabel="Back to issues"
      close={props.close} beforeTitle={toggle} actions={actions()}>{body()}</PlanDialog>
  }>
    <Portal mount={props.mount}>
      <section class="modal plan-dialog plan-drawer is-expanded" id="project-issue-dialog" aria-labelledby="project-issue-dialog-title"
        ref={el => queueMicrotask(() => el.querySelector<HTMLElement>("#issue-detail")?.focus({ preventScroll: true }))}
        onKeyDown={event => {
          if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing &&
              event.currentTarget.contains(event.target) && !event.target.closest("[aria-expanded=true]")) {
            event.preventDefault();
            props.close();
          }
        }}>
        <header class="modal-heading">
          {toggle}<h2 id="project-issue-dialog-title">{props.title}</h2>
          {actions()}
          <Button class="button icon-button" aria-label="Back to issues" onClick={props.close}><Icon name="close" /></Button>
        </header>
        {body()}
      </section>
    </Portal>
  </Show>;
}

function IssueEditor(props: DetailProps & { initial: ProjectIssue }) {
  const p = props.planning;
  const saved = createMemo(() => p.plan.issues.find(item => item.id === props.id));
  const initial = props.initial;
  const [draft, setDraft] = createSignal<IssueEdit>({});
  const [labelText, setLabelText] = createSignal("");
  const [comment, setComment] = createSignal("");
  const [confirm, setConfirm] = createSignal<"delete" | { discard(): void }>();
  const [saving, setSaving] = createSignal(false);
  const [removing, setRemoving] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [preparing, setPreparing] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<boolean> | undefined;
  let composing = false;
  let title!: HTMLTextAreaElement;
  let imagePicker!: HTMLInputElement;
  let base = initial;
  let disposed = false;
  onCleanup(() => { disposed = true; clearTimeout(timer); });
  const source = () => saved() ?? initial;
  const value = createMemo(() => ({ ...source(), ...draft() }));
  // Preserve the editor's own attachment array when a save returns equivalent images.
  const images = createMemo<ProjectIssue["images"]>(previous => {
    if ("images" in draft()) return draft().images;
    return different(previous, source().images) ? source().images : previous;
  });
  const key = (id: number) => issueKey(p.project, id);
  const children = createMemo(() => p.plan.issues.filter(item => item.parentId === initial.id));
  const parentId = createMemo(() => value().parentId);
  const milestoneId = createMemo(() => value().milestoneId);
  const parent = createMemo(() => p.plan.issues.find(item => item.id === parentId()));
  const inherited = createMemo(() => p.plan.milestones.find(item => item.id === parent()?.milestoneId));
  const choices = createMemo(() => new Map(p.plan.issues.map(item => [item.id, issueChoice(p.project, item)])));
  const parents = createMemo(() => p.plan.issues.filter(item => !item.parentId && item.id !== initial.id)
    .map(item => choices().get(item.id)!));
  const committedLabels = createMemo(() => value().labels);
  const labels = createMemo(() => [...new Set([...committedLabels(), ...labelText().split(",").map(s => s.trim()).filter(Boolean)])]);
  const labelError = () => labels().length > 20 ? "Use at most 20 labels." :
    labels().some(label => label.length > 40) ? "Labels must be 40 characters or shorter." : "";
  // Keep unrelated edits from rechecking attachments or invalidating the conflict check on every keystroke.
  const modified = names.map(name => {
    const next = createMemo(() => name === "title" ? value().title.trim() : value()[name]);
    return createMemo(() => different(next(), source()[name]) ? name : undefined);
  });
  const changed = createMemo(() => modified.map(field => field()).filter(name => name !== undefined));
  const dirty = () => !!changed().length || !!labelText().trim() || !!comment().trim() || preparing();
  const stale = createMemo(() => !saving() && (!saved() || changed().some(name =>
    name === "description" || name === "images"
      ? base.description !== source().description || different(base.images, source().images)
      : different(base[name], source()[name]))));
  const disabled = () => removing() || p.disabled;
  const valid = () => !disabled() && !preparing() && !composing && !stale() && !labelError() && !!value().title.trim() &&
    value().description.length <= 32768;
  onCleanup(guardHistory(() => {
    if (removing() || saving()) return false;
    if (dirty() && (comment().trim() || failed() || !valid() || confirm())) return window.confirm("Discard unsaved issue changes?");
    commitLabels();
    if (changed().length) void save();
    return true;
  }));
  function queue() {
    clearTimeout(timer);
    if (!composing) timer = setTimeout(() => void save(), 500);
  }
  function edit(patch: IssueEdit) {
    if (!saving() && !changed().length) base = source();
    setDraft(current => ({ ...current, ...patch }));
    if ("title" in patch || "description" in patch) queue();
    else void save();
  }
  function commitLabels() {
    if (!labelText().trim() || labelError() || composing) return;
    const next = labels();
    setLabelText("");
    edit({ labels: next });
  }
  function reset() {
    clearTimeout(timer);
    setFailed(false);
    setDraft({});
    setLabelText("");
    base = source();
  }
  async function leave(action: () => void) {
    if (removing()) return;
    commitLabels();
    if (dirty() && (!valid() || failed() || comment().trim())) { setConfirm({ discard: action }); return; }
    if (await save() && !disposed && !dirty() && !confirm()) action();
  }
  const open = (id: number) => leave(() => p.openIssue(id));
  function back() {
    if (confirm()) { setConfirm(undefined); queue(); }
    else leave(props.close);
  }

  async function save(): Promise<boolean> {
    clearTimeout(timer);
    while (writing) {
      if (!await writing) return false;
    }
    if (disposed || removing() || confirm()) return false;
    if (!changed().length) return true;
    if (failed() || !valid()) return false;
    const snapshot = draft();
    const next = { ...value(), title: value().title.trim() };
    const note = changed().map(name => name === "status" || name === "priority"
      ? `${name} to ${next[name]}` : fields[name]).join(", ");
    const issue = recordActivity(next, `Updated ${note}`);
    setSaving(true);
    writing = p.save(updateIssue(p.plan, issue));
    const ok = await writing;
    writing = undefined;
    if (disposed) return ok;
    batch(() => {
      if (ok) {
        base = issue;
        // Only release fields confirmed by this write, never later typing or a newer selection.
        const remaining = { ...draft() };
        for (const name of names) {
          if (name === "title" && title.matches(":focus") && remaining.title !== issue.title) continue;
          if (name in snapshot && remaining[name] === snapshot[name]) delete remaining[name];
        }
        setDraft(remaining);
      } else {
        clearTimeout(timer);
        setFailed(true);
      }
      setSaving(false);
    });
    return ok;
  }
  async function accept() {
    const action = confirm();
    if (!action || removing() || saving()) return;
    if (action !== "delete") { action.discard(); return; }
    if (p.disabled) return;
    setRemoving(true);
    const ok = await p.save(removeIssue(p.plan, initial.id, key(initial.id)));
    if (disposed) return;
    setRemoving(false);
    if (ok) props.close();
  }

  return <IssueSurface mount={props.mount} expanded={props.expanded} toggleExpanded={props.toggleExpanded} title={key(initial.id)} close={back}
    actions={<Show when={!confirm()}>
      <Button class="button icon-button" aria-label="Add issue images" title="Add images"
        disabled={disabled() || preparing()} onClick={() => imagePicker.click()}><Icon name="image" /></Button>
      <Button class="button icon-button issue-danger" title="Delete issue" aria-label="Delete issue"
        disabled={disabled() || !saved()} onClick={() => setConfirm("delete")}><Icon name="trash" /></Button>
    </Show>}>
    <div class="issue-detail" id="issue-detail" tabIndex={-1} data-issue-id={value().id} aria-busy={saving()}
      onCompositionStart={() => { composing = true; clearTimeout(timer); }}
      onCompositionEnd={() => { composing = false; queue(); }}
      onKeyDown={event => {
        if (event.defaultPrevented || event.isComposing || !event.currentTarget.contains(event.target) ||
            event.target.closest("[aria-expanded=true]")) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && !confirm()) {
          event.preventDefault();
          commitLabels();
          void save();
        }
      }}>
      <Show when={confirm()}>{action =>
        <div class="issue-confirm" role="alert">
          <span>{action() === "delete"
            ? `Delete ${key(initial.id)}?${children().length ? " Sub-issues will be kept." : ""}`
            : "Discard unsaved edits?"}</span>
          <Button class="button text-button" ref={el => queueMicrotask(() => el.focus())} disabled={removing()}
            onClick={back}>Cancel</Button>
          <Button class="button issue-danger" disabled={removing() || saving() || action() === "delete" && p.disabled} onClick={() => void accept()}>
            {action() === "delete" ? "Delete" : "Discard"}
          </Button>
        </div>
      }</Show>
      <div inert={!!confirm()}>
        <textarea ref={title} class="editor-title" id="issue-title" aria-label="Issue title" placeholder="Issue title"
          rows={1} autocomplete="off" maxLength={160} value={value().title} readOnly={disabled()}
          onInput={event => edit({ title: event.currentTarget.value.replace(/\n/g, " ") })}
          onBlur={() => { if (!composing) void save(); }}
          onKeyDown={event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void save(); } }} />
        <Show when={!value().title.trim()}><p class="project-problem" role="alert">Give this issue a title.</p></Show>
        <Show when={failed() && !stale()}>
          <div class="project-problem" role="alert">Issue not saved.
            <Button class="button text-button" onClick={() => { setFailed(false); void save(); }}>Retry</Button>
            <Button class="button text-button" onClick={reset}>Discard</Button>
          </div>
        </Show>
        <Show when={stale()}>
          <div class="project-problem" role="alert">
            {saved() ? "This issue changed. Copy your edits before reloading." : "This issue was deleted."}
            <Show when={saved()}><Button class="button text-button" onClick={reset}>Reload issue</Button></Show>
          </div>
        </Show>
        <IssueDescription pickerRef={el => { imagePicker = el; }} value={value().description} disabled={disabled()} change={edit}
          images={images()} preparing={preparing()} setPreparing={busy => {
            setPreparing(busy);
            if (!busy && changed().length) queue();
          }} />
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
              <IssueMilestone milestones={p.plan.milestones} disabled={disabled()} placeholder="None"
                inherited={inherited()?.title} value={milestoneId()} change={milestoneId => edit({ milestoneId })} />
            </div>
          </Show>
          <Show when={!children().length && parents().length}>
            <div class="issue-property">
              <span>Parent</span>
              <div class="issue-reference">
                <Picker id="issue-parent" label="Parent issue" search="Search parent issues" icon="fork" placeholder="None" value={parentId()?.toString()}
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
                onInput={event => setLabelText(event.currentTarget.value)} onBlur={commitLabels}
                onKeyDown={event => {
                  if (event.key !== "Enter" || event.isComposing || labelError()) return;
                  event.preventDefault();
                  commitLabels();
                }} />
            </label>
          </div>
        </div>
        <Show when={labelError()}><p class="project-problem" role="alert">{labelError()}</p></Show>
        <IssueRelations planning={p} choices={choices()} issue={value()} disabled={disabled()} open={open} change={edit} />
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
      </div>
    </div>
  </IssueSurface>;
}

function IssueRelations(props: {
  planning: Pick<PlanningProps, "plan" | "project">; issue: ProjectIssue; disabled: boolean; open?(id: number): void; change(patch: IssueEdit): void;
  choices: ReadonlyMap<number, ReturnType<typeof issueChoice>>;
}) {
  const p = props.planning;
  const [kind, setKind] = createSignal<typeof issueRelations[number]>("Blocked by");
  const id = createMemo(() => props.issue.id);
  const relations = createMemo(() => props.issue.relations);
  const title = (id: number) => props.choices.get(id)?.label ?? `${issueKey(p.project, id)} · `;
  const blocked = createMemo(() => dependents(p.plan.issues, id()));
  const targets = createMemo(() => {
    const excluded = kind() === "Blocked by" ? new Set(blocked()) : new Set([id()]);
    for (const link of relations()) excluded.add(link.issueId);
    const options = [];
    for (const [id, choice] of props.choices) if (!excluded.has(id)) options.push(choice);
    return options;
  });
  const incoming = createMemo(() => p.plan.issues.flatMap(item => item.relations.filter(link =>
    link.issueId === id()).map(link => ({ id: item.id, type: link.type === "Blocked by" ? "Blocks" : link.type }))));
  return <Show when={p.plan.issues.some(item => item.id !== id())}>
    <div class="issue-property">
      <span>Relations</span>
      <div class="issue-relations">
        <div class="issue-select-pair">
          <SelectControl id="issue-relation-type" label="Relation type" value={kind()} disabled={props.disabled}
            options={issueRelations.map(type => ({ value: type, label: type }))}
            onChange={value => setKind(issueRelations.find(type => type === value) ?? kind())} />
          <SearchSelectControl id="issue-relation" label="Related issue" placeholder="Link issue…" value={undefined}
            disabled={props.disabled || !targets().length || relations().length >= 64} options={targets()}
            onChange={id => props.change({ relations: [...relations(), { type: kind(), issueId: Number(id) }] })} />
        </div>
        <For each={relations()}>{link =>
          <div class="issue-link-row">
            <Button class="project-inline issue-link" disabled={!props.open} onClick={() => props.open?.(link.issueId)}>
              <span class="muted">{link.type}</span><span>{title(link.issueId)}</span>
            </Button>
            <Button class="button icon-button" aria-label={`Remove relation to ${issueKey(p.project, link.issueId)}`}
              disabled={props.disabled} onClick={() => props.change({ relations: relations().filter(item => item !== link) })}>
              <Icon name="close" />
            </Button>
          </div>
        }</For>
        <For each={incoming()}>{link =>
          <Button class="project-inline issue-link" onClick={() => props.open?.(link.id)}>
            <span class="muted">{link.type}</span><span>{title(link.id)}</span>
          </Button>
        }</For>
      </div>
    </div>
  </Show>;
}
