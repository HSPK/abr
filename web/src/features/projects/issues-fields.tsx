import { For, Show, createMemo, createSignal, createUniqueId, onCleanup, type JSX } from "solid-js";
import { Selection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { issueKey, issuePriorities, issueStatuses, type ProjectIssue, type ProjectPlan, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { RemovableChip } from "../../components/chips.tsx";
import { DeferredSelect, Picker, SearchSelectControl } from "../../components/select-control.tsx";
import { FormattedBody } from "./document-editor.tsx";
import { insertIssueImages } from "./issue-images.tsx";
import { issueProgress, singleLineIssueText } from "./issues-model.ts";
import { milestoneChoices, MilestoneMark } from "./milestones.tsx";
import { prepareIssueImage } from "../composer/images.ts";
import "./issue-tree.css";

export function readIssueTitle(field: HTMLTextAreaElement) {
  const text = singleLineIssueText(field.value);
  if (text !== field.value) {
    const { selectionStart, selectionEnd, selectionDirection } = field;
    field.value = text;
    field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  }
  return text;
}

const labelsByIssues = new WeakMap<ProjectIssue[], { value: string; label: string }[]>();
export function labelChoices(issues: ProjectIssue[]) {
  const cached = labelsByIssues.get(issues);
  if (cached) return cached;
  const labels = new Set<string>();
  for (const issue of issues) for (const label of issue.labels) labels.add(label);
  const options = [...labels].sort().map(value => ({ value, label: value }));
  labelsByIssues.set(issues, options);
  return options;
}

export function IssueLabelChips(props: {
  labels: string[]; disabled: boolean; creating?: boolean; change(labels: string[]): void;
}) {
  return <For each={props.labels}>{label =>
    <RemovableChip variant="label" label={`Remove label ${label}`} disabled={props.disabled}
      onRemove={() => props.change(props.labels.filter(item => item !== label))}>
      {props.creating ? <span>{label}</span> : label}
    </RemovableChip>
  }</For>;
}

export function IssueLabelInput(props: {
  id: string; issues: ProjectIssue[]; labels: string[]; value: string; disabled: boolean;
  creating?: boolean; subIssue?: boolean; invalid?: boolean;
  input(value: string): void; commit(): void;
}) {
  const options = () => {
    const parts = props.value.split(",");
    const query = parts.pop()!.trim().toLowerCase();
    const excluded = new Set([...props.labels, ...parts.map(part => part.trim())]);
    const matches = [];
    for (const option of labelChoices(props.issues)) {
      if (excluded.has(option.value) || !option.value.toLowerCase().includes(query)) continue;
      matches.push(option);
      if (matches.length === 64) break;
    }
    return matches;
  };
  return <SearchSelectControl id={props.id} label={props.subIssue ? "Sub-issue labels" : "Issue labels"}
    placeholder={props.creating ? "Labels" : "Add label"} value={props.value} disabled={props.disabled}
    options={options()} triggerMode="focus" sameWidth={false}
    freeText={{
      class: props.creating ? "project-inline create-label" : "project-inline",
      icon: props.creating && !props.subIssue ? "tag" : "label", maxLength: 840,
      get invalid() { return props.invalid; },
      input: value => props.input(singleLineIssueText(value)), commit: props.commit, blur: props.creating ? undefined : props.commit,
    }}
    onChange={value => {
      props.input(props.value.slice(0, props.value.lastIndexOf(",") + 1) + value);
      props.commit();
    }} />;
}

export function IssueStatusIcon(props: { status: ProjectIssue["status"] }) {
  return <>{statusIcon(props.status)}</>;
}

// The glyphs are static. Give each trigger and menu item its own DOM copy.
function issueGlyph<T extends string>(draw: (value: T) => JSX.Element) {
  const templates = new Map<T, SVGSVGElement>();
  return (value: T) => {
    let template = templates.get(value);
    if (!template) {
      template = draw(value) as SVGSVGElement;
      // Drop Solid's empty text placeholders for inactive branches before cloning.
      template.normalize();
      templates.set(value, template);
    }
    return template.cloneNode(true);
  };
}

const statusIcon = issueGlyph((status: ProjectIssue["status"]) => {
  return <svg class="issue-symbol" data-status={status} viewBox="0 0 16 16" aria-hidden="true"
    stroke="currentColor" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="8" cy="8" r="6.25" stroke-dasharray={status === "Backlog" ? "1.5 2.45" : undefined} />
    {status === "In progress" && <path d="M8 4a4 4 0 0 1 0 8Z" fill="currentColor" stroke="none" />}
    {status === "In review" && <circle cx="8" cy="8" r="3.4" fill="currentColor" />}
    {status === "Done" && <path d="m4.8 8.1 2.1 2.1 4.2-4.4" />}
    {status === "Canceled" && <path d="m6 6 4 4m0-4-4 4" />}
  </svg>;
});

const priorityIcon = issueGlyph((priority: ProjectIssue["priority"]) => {
  return <svg class="issue-symbol" data-priority={priority} viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    {priority === "None" &&
      <path d="M2 8h2m3 0h2m3 0h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
    }
    {priority === "Urgent" && <>
      <rect x="1" y="1" width="14" height="14" rx="2.5" />
      <path d="M7 4h2l-.25 5h-1.5z" fill="var(--panel)" />
      <circle cx="8" cy="11.25" r="1" fill="var(--panel)" />
    </>}
    {priority !== "None" && priority !== "Urgent" && <>
      <rect x="1.5" y="8" width="3" height="6" rx="1" />
      <rect x="6.5" y="5" width="3" height="9" rx="1" opacity={priority === "Low" ? ".3" : "1"} />
      <rect x="11.5" y="2" width="3" height="12" rx="1" opacity={priority === "High" ? "1" : ".3"} />
    </>}
  </svg>;
});

export const statuses = issueStatuses.map(status => ({ value: status, label: status, icon: () => statusIcon(status) }));
export const priorities = issuePriorities.map(priority => ({
  value: priority, label: priority === "None" ? "No priority" : priority, icon: () => priorityIcon(priority),
}));

type StatusProps = {
  issue: Pick<ProjectIssue, "title" | "status">; disabled: boolean;
  change(status: ProjectIssue["status"], note: string): void;
};

function StatusSelect(props: StatusProps & { id: string; showLabel?: boolean; title?: string }) {
  return <DeferredSelect showLabel={props.showLabel} id={props.id}
    label={props.showLabel ? "Issue status" : `Status of ${props.issue.title}`} value={props.issue.status}
    title={props.title} options={statuses} sameWidth={false} contentClass="issue-options"
    disabled={props.disabled} onChange={value => {
      const status = issueStatuses.find(option => option === value);
      if (status) props.change(status, `Changed status from ${props.issue.status} to ${status}`);
    }} />;
}

export function QuickIssueStatus(props: StatusProps) {
  const id = `quick-issue-status-${createUniqueId()}`;
  return <div class="issue-menus quick-issue-status" data-compact="true" data-select-surface="compact"><StatusSelect {...props} id={id} /></div>;
}

export function IssueMenus(props: {
  issue: Pick<ProjectIssue, "id" | "title" | "status" | "priority">; disabled: boolean; compact?: boolean;
  priorityPlaceholder?: string; subIssue?: boolean;
  change(patch: Partial<Pick<ProjectIssue, "status" | "priority">>, note: string): void;
}) {
  const compact = props.compact;
  const prefix = props.subIssue ? "sub-issue" : "issue";
  const suffix = compact ? `-${props.issue.id}` : "";
  const status = <StatusSelect showLabel={!compact} id={`${prefix}-status${suffix}`} issue={props.issue}
    title={compact ? props.issue.status : undefined} disabled={props.disabled}
    change={(status, note) => props.change({ status }, note)} />;
  const priority = <DeferredSelect showLabel={!compact} id={`${prefix}-priority${suffix}`}
    label={compact ? `Priority of ${props.issue.title}` : "Issue priority"} value={props.issue.priority}
    triggerLabel={props.issue.priority === "None" ? props.priorityPlaceholder : undefined}
    title={compact ? (props.issue.priority === "None" ? "No priority" : `${props.issue.priority} priority`) : undefined}
    options={priorities} sameWidth={false} contentClass="issue-options" disabled={props.disabled}
    onChange={value => {
      const priority = issuePriorities.find(option => option === value);
      if (priority) props.change({ priority }, `Changed priority from ${props.issue.priority} to ${priority}`);
    }} />;
  return <div class="issue-menus" data-compact={compact}>
    {compact ? status : <div class="issue-property"><span>Status</span>{status}</div>}
    {compact ? priority : <div class="issue-property"><span>Priority</span>{priority}</div>}
  </div>;
}

function createIssueChoice(project: ProjectTarget, issue: ProjectIssue) {
  return { value: String(issue.id), label: issue.title, hint: issueKey(project, issue.id), icon: () => statusIcon(issue.status) };
}

export function parentChoices(project: ProjectTarget, issues: ProjectIssue[], exclude?: ReadonlySet<number>) {
  return issues.filter(issue => !exclude?.has(issue.id))
    .map(issue => {
      const last = issue.activity.at(-1);
      return { issue, at: last ? Date.parse(last.at) : -Infinity };
    })
    .sort((a, b) => b.at - a.at)
    .map(({ issue }) => issueChoice(project, issue));
}

// Preserve the selected option and its search text across parent and relation menus.
const issueChoices = new WeakMap<ProjectIssue, {
  cwd: string; status: ProjectIssue["status"]; option: ReturnType<typeof createIssueChoice>;
}>();
export function issueChoice(project: ProjectTarget, issue: ProjectIssue) {
  const cached = issueChoices.get(issue);
  if (cached && cached.cwd === project.cwd && cached.status === issue.status &&
    cached.option.value === String(issue.id) && cached.option.label === issue.title) {
    return cached.option;
  }
  const option = createIssueChoice(project, issue);
  issueChoices.set(issue, { cwd: project.cwd, status: issue.status, option });
  return option;
}

export function IssueMilestone(props: {
  plan: ProjectPlan; value?: string; parentMilestoneId?: string; placeholder: string;
  disabled: boolean; subIssue?: boolean; change(milestoneId?: string): void;
}) {
  const locked = () => !!props.subIssue && !props.value && !!props.parentMilestoneId;
  const [open, setOpen] = createSignal(false);
  const value = () => props.value ?? props.parentMilestoneId;
  const title = createMemo(() => {
    const id = value();
    return id && props.plan.milestones.find(item => item.id === id)?.title;
  });
  const options = createMemo(() => {
    if (!open()) {
      const id = value(), label = title();
      if (!id || !label) return [];
      return [{ value: id, label, icon: () => <MilestoneMark percent={issueProgress(props.plan, id).percent} /> }];
    }
    const items = milestoneChoices(props.plan);
    if (props.parentMilestoneId && !props.value) return items;
    return [{ value: "", label: props.parentMilestoneId ? "Use parent milestone" : "No milestone", icon: () => <MilestoneMark /> }, ...items];
  });
  return <Picker id={props.subIssue ? "sub-issue-milestone" : "issue-milestone"} label="Issue milestone" search="Search milestones"
    onOpenChange={setOpen}
    icon="milestone" placeholder={props.placeholder} options={options()} value={value()}
    disabled={locked() || props.disabled || !props.plan.milestones.length} onChange={props.change} />;
}

export function IssueDescription(props: {
  value: string; disabled: boolean; images: ProjectIssue["images"]; subIssue?: boolean;
  change(body: Pick<ProjectIssue, "description" | "images">): void;
  preparing: boolean; setPreparing(value: boolean): void; pickerRef(el: HTMLInputElement): void;
}) {
  const [error, setError] = createSignal("");
  let editor!: EditorView;
  let disposed = false;
  onCleanup(() => { disposed = true; });
  async function attach(files: File[], pos?: number) {
    if (!files.length || props.preparing || props.disabled) return;
    const count = props.images?.length ?? 0;
    const { doc } = editor.state;
    const selection = pos === undefined ? editor.state.selection : Selection.near(doc.resolve(pos));
    if (selection.$from.parent.type.spec.code) {
      setError("Insert images outside code blocks.");
      return;
    }
    setError("");
    props.setPreparing(true);
    try {
      const images = [];
      for (const file of files) {
        images.push(await prepareIssueImage(file));
        if (disposed || props.disabled) return;
      }
      if (editor.state.doc !== doc) { setError("The description changed. Insert the images again."); return; }
      insertIssueImages(editor, selection, images, count);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Cannot attach image.");
    } finally { if (!disposed) props.setPreparing(false); }
    if (!disposed && !props.disabled) editor.focus();
  }
  return <div class="issue-description" aria-busy={props.preparing}>
    <input type="file" hidden multiple accept="image/*" ref={props.pickerRef} aria-label="Choose issue images"
      onChange={event => { void attach([...(event.currentTarget.files ?? [])]); event.currentTarget.value = ""; }} />
    <FormattedBody id={props.subIssue ? "sub-issue-description" : "issue-description"}
      label={props.subIssue ? "Sub-issue description" : "Issue description"} placeholder="Add description…"
      value={props.value} locked={props.disabled || props.preparing} images={props.images}
      editorRef={view => { editor = view; }} addImages={attach}
      change={(description, _, images) => props.change({ description, images })} />
    <Show when={props.value.length > 32768}><p class="project-problem" role="alert">Shorten the description to 32,768 characters.</p></Show>
    <Show when={error()}><p class="project-problem" role="alert">{error()}</p></Show>
    <Show when={props.preparing}><span class="muted" role="status">Preparing…</span></Show>
  </div>;
}
