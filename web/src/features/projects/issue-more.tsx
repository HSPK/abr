import { For, Show, createMemo, createSignal } from "solid-js";
import { issueKey, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { Picker, PickerList, PickerPopover } from "../../components/select-control.tsx";
import { issueChoice } from "./issues-fields.tsx";
import { TargetDate } from "./plan-facts.tsx";

type Relation = ProjectIssue["relations"][number]["type"] | "Blocks";
type Property = "Parent issue" | Relation;
export type IssueDraft = Omit<ProjectIssue, "relations"> & { relations: { type: Relation; issueId: number }[] };

const properties = {
  "Parent issue": ["fork", "Parent issue"],
  Related: ["link", "Related issue"],
  "Blocked by": ["arrow-up", "Blocked by"],
  Blocks: ["arrow-down", "Blocks"],
  Duplicate: ["copy", "Duplicate"],
} satisfies Record<Property, [string, string]>;

export function IssueMore(props: {
  project: ProjectTarget; issues: ProjectIssue[]; draft: IssueDraft; disabled: boolean;
  edit(patch: Partial<IssueDraft>): void;
}) {
  const parents = createMemo(() => props.issues.filter(item => !item.parentId).map(item => issueChoice(props.project, item)));
  const links = createMemo(() => props.draft.relations);
  const excluded = createMemo(() => new Set(links().map(link => link.issueId)));
  const available = (item: ProjectIssue, type: Property) =>
    !excluded().has(item.id) && (type !== "Blocks" || item.relations.length < 64);
  const targets = (type: Property, current?: number) => {
    if (type === "Parent issue") return parents();
    return props.issues.filter(item => item.id === current || available(item, type)).map(item => issueChoice(props.project, item));
  };
  function choose(type: Property, value?: string, current?: number) {
    const id = value ? Number(value) : undefined;
    if (type === "Parent issue") { props.edit({ parentId: id }); return; }
    const relations = links().filter(link => link.issueId !== current);
    if (id) relations.push({ type, issueId: id });
    props.edit({ relations });
  }
  const date = (close?: () => void) => <TargetDate id="issue-due-date" label="Due date" placeholder="Due date"
    value={props.draft.dueDate} disabled={props.disabled}
    change={value => { close?.(); props.edit({ dueDate: value || undefined }); }} />;
  return <>
    <Show when={props.draft.dueDate}>{date()}</Show>
    <Show when={props.draft.parentId}>
      <Picker id="issue-parent" icon="fork" label="Parent issue" search="Search parent issues" clearable
        value={String(props.draft.parentId)} disabled={props.disabled} options={parents()} onChange={id => choose("Parent issue", id)} />
    </Show>
    <For each={links()}>{link =>
      <Picker icon={properties[link.type][0]} label={`${link.type} ${issueKey(props.project, link.issueId)}`}
        search="Search issues" clearable disabled={props.disabled} value={String(link.issueId)}
        options={targets(link.type, link.issueId)} onChange={id => choose(link.type, id, link.issueId)} />
    }</For>
    <PickerPopover class="button icon-button" label="More properties" disabled={props.disabled} trigger={<Icon name="ellipsis" />}>
      {close => {
        const [property, setProperty] = createSignal<Property>();
        return <Show when={property()} keyed fallback={<div class="issue-more">
          <Show when={!props.draft.dueDate}>{date(close)}</Show>
          <For each={Object.keys(properties) as Property[]}>{type =>
            <Button class="context-item" disabled={type === "Parent issue" ? !parents().length :
              links().length >= 64 || !props.issues.some(item => available(item, type))}
              onClick={() => setProperty(type)}>
              <Icon name={properties[type][0]} />{properties[type][1]}<Icon name="chevron" />
            </Button>
          }</For>
        </div>}>{type =>
          <PickerList label="Search issues" options={targets(type)} back={() => setProperty(undefined)}
            value={type === "Parent issue" ? props.draft.parentId?.toString() : undefined}
            onChange={id => { choose(type, id); close(); }} />
        }</Show>;
      }}
    </PickerPopover>
  </>;
}
