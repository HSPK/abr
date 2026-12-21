import { For, Show, createSignal, onCleanup, type JSX } from "solid-js";
import { binaryBytes, MAX_IMAGES } from "../../../../extensions/copilot/image-input.mjs";
import { issueKey, issuePriorities, issueStatuses, type ProjectIssue, type ProjectMilestone, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { DeferredSelect, Picker, SelectControl } from "../../components/select-control.tsx";
import { FormattedBody } from "./document-editor.tsx";
import { prepareImage } from "../composer/images.ts";

export function IssueStatusIcon(props: { status: ProjectIssue["status"] }) {
  return <svg class="issue-symbol" data-status={props.status} viewBox="0 0 16 16" aria-hidden="true"
    stroke="currentColor" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="8" cy="8" r="6.25" stroke-dasharray={props.status === "Backlog" ? "1.5 2.45" : undefined} />
    <Show when={props.status === "In progress"}><path d="M8 4a4 4 0 0 1 0 8Z" fill="currentColor" stroke="none" /></Show>
    <Show when={props.status === "In review"}><circle cx="8" cy="8" r="3.4" fill="currentColor" /></Show>
    <Show when={props.status === "Done"}><path d="m4.8 8.1 2.1 2.1 4.2-4.4" /></Show>
    <Show when={props.status === "Canceled"}><path d="m6 6 4 4m0-4-4 4" /></Show>
  </svg>;
}

function PriorityIcon(props: { priority: ProjectIssue["priority"] }) {
  return <svg class="issue-symbol" data-priority={props.priority} viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    <Show when={props.priority === "None"}>
      <path d="M2 8h2m3 0h2m3 0h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
    </Show>
    <Show when={props.priority === "Urgent"}>
      <rect x="1" y="1" width="14" height="14" rx="2.5" />
      <path d="M7 4h2l-.25 5h-1.5z" fill="var(--panel)" />
      <circle cx="8" cy="11.25" r="1" fill="var(--panel)" />
    </Show>
    <Show when={props.priority !== "None" && props.priority !== "Urgent"}>
      <rect x="1.5" y="8" width="3" height="6" rx="1" />
      <rect x="6.5" y="5" width="3" height="9" rx="1" opacity={props.priority === "Low" ? ".3" : "1"} />
      <rect x="11.5" y="2" width="3" height="12" rx="1" opacity={props.priority === "High" ? "1" : ".3"} />
    </Show>
  </svg>;
}

const statuses = issueStatuses.map(status => ({ value: status, label: status, icon: () => <IssueStatusIcon status={status} /> }));
export const priorities = issuePriorities.map(priority => ({
  value: priority, label: priority === "None" ? "No priority" : priority, icon: () => <PriorityIcon priority={priority} />,
}));

export function IssueMenus(props: {
  issue: Pick<ProjectIssue, "id" | "title" | "status" | "priority">; disabled: boolean; compact?: boolean; children?: JSX.Element;
  change(patch: Partial<Pick<ProjectIssue, "status" | "priority">>, note: string): void;
}) {
  const suffix = () => props.compact ? `-${props.issue.id}` : "";
  const label = (field: string) => props.compact ? `${field} of ${props.issue.title}` : `Issue ${field.toLowerCase()}`;
  const Control = props.compact ? DeferredSelect : SelectControl;
  return <div class="issue-menus" data-compact={props.compact}>
    {props.children}
    <div classList={{ "issue-property": !props.compact }} title={props.compact ? props.issue.status : undefined}>
      <Show when={!props.compact}><span>Status</span></Show>
      <Control id={`issue-status${suffix()}`} label={label("Status")} value={props.issue.status}
        options={statuses} sameWidth={false} contentClass="issue-options" disabled={props.disabled}
        onChange={value => {
          const status = issueStatuses.find(option => option === value);
          if (status) props.change({ status }, `Changed status from ${props.issue.status} to ${status}`);
        }} />
    </div>
    <div classList={{ "issue-property": !props.compact }}
      title={props.compact ? (props.issue.priority === "None" ? "No priority" : `${props.issue.priority} priority`) : undefined}>
      <Show when={!props.compact}><span>Priority</span></Show>
      <Control id={`issue-priority${suffix()}`} label={label("Priority")} value={props.issue.priority}
        options={priorities} sameWidth={false} contentClass="issue-options" disabled={props.disabled}
        onChange={value => {
          const priority = issuePriorities.find(option => option === value);
          if (priority) props.change({ priority }, `Changed priority from ${props.issue.priority} to ${priority}`);
        }} />
    </div>
  </div>;
}

export function issueChoice(project: ProjectTarget, issue: ProjectIssue) {
  return { value: String(issue.id), label: `${issueKey(project, issue.id)} · ${issue.title}` };
}

export function IssueMilestone(props: {
  milestones: ProjectMilestone[]; value?: string; inherited?: string; placeholder: string;
  disabled: boolean; change(milestoneId?: string): void;
}) {
  return <Picker id="issue-milestone" label="Issue milestone" search="Search milestones" icon="milestone"
    clearable disabled={props.disabled || !props.milestones.length} value={props.value} onChange={props.change}
    placeholder={props.inherited ? `Inherited: ${props.inherited}` : props.placeholder}
    options={props.milestones.map(item => ({ value: item.id, label: item.title }))} />;
}

export function IssueDescription(props: {
  value: string; disabled: boolean; change(value: string): void;
  images: ProjectIssue["images"]; changeImages(images: ProjectIssue["images"]): void;
  preparing: boolean; setPreparing(value: boolean): void; pickerRef(el: HTMLInputElement): void;
}) {
  const [error, setError] = createSignal("");
  let disposed = false;
  onCleanup(() => { disposed = true; });
  async function attach(files: File[]) {
    if (!files.length || props.preparing || props.disabled) return;
    if ((props.images?.length ?? 0) + files.length > MAX_IMAGES) {
      setError(`Attach up to ${MAX_IMAGES} images.`);
      return;
    }
    setError("");
    props.setPreparing(true);
    try {
      for (const file of files) {
        const image = await prepareImage(file, 96 * 1024, 1024);
        if (disposed) return;
        props.changeImages([...(props.images ?? []), image]);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Cannot attach image.");
    } finally { props.setPreparing(false); }
  }
  return <div class="issue-description" onPaste={event => {
    const files = [...(event.clipboardData?.files ?? [])].filter(file => file.type.startsWith("image/"));
    if (files.length) { event.preventDefault(); void attach(files); }
  }}>
    <input type="file" hidden multiple accept="image/*" ref={props.pickerRef} aria-label="Choose issue images"
      onChange={event => { void attach([...(event.currentTarget.files ?? [])]); event.currentTarget.value = ""; }} />
    <FormattedBody id="issue-description" label="Issue description" placeholder="Add description…"
      value={props.value} locked={props.disabled} change={props.change} />
    <Show when={props.value.length > 32768}><p class="project-problem" role="alert">Shorten the description to 32,768 characters.</p></Show>
    <Show when={error()}><p class="project-problem" role="alert">{error()}</p></Show>
    <div class="issue-images" aria-busy={props.preparing}>
      <For each={props.images}>{(image, index) => {
        const url = URL.createObjectURL(new Blob([binaryBytes(atob(image.data))], { type: image.mimeType }));
        onCleanup(() => URL.revokeObjectURL(url));
        return <span>
          <a href={url} target="_blank" rel="noopener noreferrer"><img alt={image.name ?? "Issue image"} src={url} /></a>
          <Button class="button icon-button" disabled={props.disabled} aria-label={`Remove image ${index() + 1}`}
            onClick={() => props.changeImages(props.images!.length === 1 ? undefined : props.images!.filter(item => item !== image))}>
            <Icon name="close" />
          </Button>
        </span>;
      }}</For>
      <Show when={props.preparing}><span role="status">Preparing…</span></Show>
    </div>
  </div>;
}
