import { For, Show, createMemo, createSignal } from "solid-js";
import { issueKey, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { PickerList, PickerPopover } from "../../components/select-control.tsx";
import { issueChoice } from "./issues-fields.tsx";
import { issueIndex } from "./issues-model.ts";
import { TargetDate } from "./plan-facts.tsx";

type Relation = ProjectIssue["relations"][number]["type"] | "Blocks";
export type IssueDraft = Omit<ProjectIssue, "relations"> & { relations: { type: Relation; issueId: number }[] };

const properties = {
  Related: ["link", "Related issue"],
  "Blocked by": ["arrow-up", "Blocked by"],
  Blocks: ["arrow-down", "Blocks"],
  Duplicate: ["copy", "Duplicate"],
} satisfies Record<Relation, [string, string]>;

export function IssueMore(props: {
  project: ProjectTarget; issues: ProjectIssue[]; draft: IssueDraft; disabled: boolean;
  subIssue?: boolean; edit(patch: Partial<IssueDraft>): void;
}) {
  const links = createMemo(() => props.draft.relations);
  // Popovers unmount on close. Keep only the last list for this plan and draft selection.
  const targets = createMemo(() => {
    const project = props.project, issues = props.issues;
    const excluded = new Set(links().map(link => link.issueId));
    const full = links().length >= 64;
    const kind = (type: Relation) => type === "Blocks" ? type : "Related";
    const available = (item: ProjectIssue, type: Relation) =>
      !excluded.has(item.id) && (type !== "Blocks" || item.relations.length < 64);
    const enabled: Partial<Record<Relation, boolean>> = {};
    let last: { type: Relation; current?: number; options: ReturnType<typeof issueChoice>[] } | undefined;
    return {
      canAdd(type: Relation) {
        return enabled[kind(type)] ??= !full && issues.some(item => available(item, type));
      },
      options(type: Relation, current?: number) {
        const group = kind(type);
        if (last?.type === group && last.current === current) return last.options;
        const options = [];
        for (const item of issues) {
          if (item.id === current || available(item, group)) options.push(issueChoice(project, item));
        }
        last = { type: group, current, options };
        return options;
      },
    };
  });
  function choose(type: Relation, value?: string, current?: number) {
    const id = value ? Number(value) : undefined;
    const relations = links().filter(link => link.issueId !== current);
    if (id) relations.push({ type, issueId: id });
    props.edit({ relations });
  }
  function list(type: Relation, close: () => void, current?: number, back?: () => void) {
    return <PickerList label="Search issues" back={back}
      options={targets().options(type, current)} value={current?.toString()} clearable={!back}
      onChange={value => {
        close();
        if (Number(value) !== current) choose(type, value, current);
      }} />;
  }
  function chip(type: Relation, id: number) {
    const label = () => `${type} ${issueKey(props.project, id)}`;
    const selected = createMemo(() => {
      const item = issueIndex(props.issues).byId.get(id);
      if (item) return issueChoice(props.project, item);
    });
    return <PickerPopover class="select-control-trigger picker-trigger"
      label={label()} disabled={props.disabled} trigger={<>
        {selected()?.icon() ?? <Icon name={properties[type][0]} />}<span>{selected()?.label || label()}</span>
      </>}>
      {close => list(type, close, id)}
    </PickerPopover>;
  }
  const date = (close?: () => void) => <TargetDate id={props.subIssue ? "sub-issue-due-date" : "issue-due-date"} label="Due date" placeholder="Due date"
    menuItem={!!close} value={props.draft.dueDate} disabled={props.disabled}
    change={value => { close?.(); props.edit({ dueDate: value || undefined }); }} />;
  return <>
    <Show when={props.draft.dueDate}>{date()}</Show>
    <For each={links()}>{link => chip(link.type, link.issueId)}</For>
    <PickerPopover class="button chip icon-button" label="More properties" disabled={props.disabled} trigger={<Icon name="ellipsis" />}>
      {close => {
        const [property, setProperty] = createSignal<Relation>();
        return <Show when={property()} keyed fallback={<>
          <Show when={!props.draft.dueDate}>{date(close)}</Show>
          <For each={Object.keys(properties) as Relation[]}>{type =>
            <Button class="context-item" disabled={!targets().canAdd(type)}
              onClick={() => setProperty(type)}>
              <Icon name={properties[type][0]} />{properties[type][1]}<Icon name="chevron" />
            </Button>
          }</For>
        </>}>{type => list(type, close, undefined, () => setProperty(undefined))}</Show>;
      }}
    </PickerPopover>
  </>;
}
