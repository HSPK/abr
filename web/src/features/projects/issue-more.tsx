import { For, Show, createMemo, createSignal } from "solid-js";
import { issueKey, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { PickerList, PickerPopover } from "../../components/select-control.tsx";
import { issueChoice } from "./issues-fields.tsx";
import { issueIndex } from "./issues-model.ts";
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
  project: ProjectTarget; issues: ProjectIssue[]; parent?: ProjectIssue; draft: IssueDraft; disabled: boolean;
  fixedParent?: boolean; edit(patch: Partial<IssueDraft>): void;
}) {
  const parentId = createMemo(() => props.draft.parentId);
  const links = createMemo(() => props.draft.relations);
  const excluded = createMemo(() => new Set(links().map(link => link.issueId)));
  const choice = createMemo(() => {
    const project = props.project;
    const choices = new WeakMap<ProjectIssue, ReturnType<typeof issueChoice>>();
    return (item: ProjectIssue) => {
      let option = choices.get(item);
      if (!option) {
        option = issueChoice(project, item);
        choices.set(item, option);
      }
      return option;
    };
  });
  const available = (item: ProjectIssue, type: Property) => type === "Parent issue" ? !item.parentId :
    !excluded().has(item.id) && (type !== "Blocks" || item.relations.length < 64);
  function choose(type: Property, value?: string, current?: number) {
    const id = value ? Number(value) : undefined;
    if (type === "Parent issue") { props.edit({ parentId: id }); return; }
    const relations = links().filter(link => link.issueId !== current);
    if (id) relations.push({ type, issueId: id });
    props.edit({ relations });
  }
  function list(type: Property, close: () => void, current?: number, back?: () => void) {
    const parent = type === "Parent issue";
    const options = createMemo(() => {
      const lookup = choice();
      const options = [];
      for (const item of props.issues) {
        if ((!parent && item.id === current) || available(item, type)) options.push(lookup(item));
      }
      return options;
    });
    return <PickerList label={parent && !back ? "Search parent issues" : "Search issues"} back={back}
      options={options()} value={(parent ? parentId() : current)?.toString()} clearable={!back}
      onChange={value => {
        close();
        if (Number(value) !== current) choose(type, value, current);
      }} />;
  }
  function chip(type: Property, id: number) {
    const parent = type === "Parent issue";
    const label = () => parent ? type : `${type} ${issueKey(props.project, id)}`;
    const selected = createMemo(() => {
      const item = parent ? props.parent : issueIndex(props.issues).byId.get(id);
      if (item && (!parent || !item.parentId)) return choice()(item);
    });
    return <PickerPopover id={parent ? "issue-parent" : undefined} class="select-control-trigger picker-trigger"
      label={label()} disabled={props.disabled} trigger={<>
        {selected()?.icon() ?? <Icon name={properties[type][0]} />}<span>{selected()?.label || label()}</span>
      </>}>
      {close => list(type, close, id)}
    </PickerPopover>;
  }
  const date = (close?: () => void) => <TargetDate id={props.fixedParent ? "sub-issue-due-date" : "issue-due-date"} label="Due date" placeholder="Due date"
    menuItem={!!close} value={props.draft.dueDate} disabled={props.disabled}
    change={value => { close?.(); props.edit({ dueDate: value || undefined }); }} />;
  return <>
    <Show when={props.draft.dueDate}>{date()}</Show>
    <Show when={!props.fixedParent && parentId()} keyed>{id => chip("Parent issue", id)}</Show>
    <For each={links()}>{link => chip(link.type, link.issueId)}</For>
    <PickerPopover class="button chip icon-button" label="More properties" disabled={props.disabled} trigger={<Icon name="ellipsis" />}>
      {close => {
        const [property, setProperty] = createSignal<Property>();
        return <Show when={property()} keyed fallback={<>
          <Show when={!props.draft.dueDate}>{date(close)}</Show>
          <For each={(Object.keys(properties) as Property[]).filter(type => !props.fixedParent || type !== "Parent issue")}>{type =>
            <Button class="context-item" disabled={(type !== "Parent issue" && links().length >= 64) ||
              !props.issues.some(item => available(item, type))}
              onClick={() => setProperty(type)}>
              <Icon name={properties[type][0]} />{properties[type][1]}<Icon name="chevron" />
            </Button>
          }</For>
        </>}>{type => list(type, close, undefined, () => setProperty(undefined))}</Show>;
      }}
    </PickerPopover>
  </>;
}
