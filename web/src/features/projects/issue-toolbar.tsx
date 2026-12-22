import { Popover } from "@kobalte/core/popover";
import { Show, type JSX } from "solid-js";
import type { ProjectIssue } from "../../../../src/protocol/projects.ts";
import { Button, Icon, PopoverTrigger } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { completedOptions, groupings, orderings, type IssueDisplay, type IssueFilters } from "./issue-view.ts";
import { priorities, statuses } from "./issues-fields.tsx";
import { milestoneChoices } from "./milestones.tsx";
import type { PlanningProps } from "./plan.ts";
import "./issue-toolbar.css";

function IssuePopup(props: { label: string; icon: string; active?: boolean; children: JSX.Element }) {
  return <Popover modal={false} preventScroll={false} placement="bottom-end" gutter={6} fitViewport overflowPadding={8}>
    <PopoverTrigger class="button chip icon-button" title={props.label} aria-label={props.label} data-active={props.active}>
      <Icon name={props.icon} />
    </PopoverTrigger>
    <Popover.Portal>
      <Popover.Content class="context-menu issue-options-panel" aria-label={props.label} data-kb-top-layer="">
        {props.children}
      </Popover.Content>
    </Popover.Portal>
  </Popover>;
}

function choices(values: readonly string[]) {
  return values.map(value => ({ value, label: value }));
}

const labelsByIssues = new WeakMap<ProjectIssue[], ReturnType<typeof choices>>();
function labelChoices(issues: ProjectIssue[]) {
  const cached = labelsByIssues.get(issues);
  if (cached) return cached;
  const labels = new Set<string>();
  for (const issue of issues) {
    for (const label of issue.labels) labels.add(label);
  }
  const options = choices([...labels].sort());
  labelsByIssues.set(issues, options);
  return options;
}

function DisplayOptions(props: { display: IssueDisplay; change(patch: Partial<IssueDisplay>): void }) {
  const grouped = () => props.display.grouping !== "No grouping";
  function select<K extends "grouping" | "subgroup" | "ordering" | "completed">(key: K, label: string,
    options: readonly IssueDisplay[K][], direction?: "reverseGroups" | "reverseOrder") {
    return <div class="issue-option">
      <span>{label}</span>
      {direction && <Button class="button icon-button" aria-label={`Reverse ${label.toLowerCase()}`}
        aria-pressed={props.display[direction]} disabled={key === "grouping" && !grouped()}
        onClick={() => props.change({ [direction]: !props.display[direction] })}>
        <Icon name={key === "grouping" ? "sort-groups" : "sort-order"} />
      </Button>}
      <SelectControl id={`issue-view-${key}`} label={label} value={props.display[key]}
        disabled={key === "subgroup" && !grouped()} options={choices(key === "subgroup"
          ? options.filter(value => value !== props.display.grouping || value === "No grouping") : options)} sameWidth={false}
        onChange={value => props.change({ [key]: value })} />
    </div>;
  }
  function toggle(key: "children" | "recent", label: string) {
    return <label class="issue-option">{label}
      <input type="checkbox" role="switch" checked={props.display[key]}
        onChange={event => props.change({ [key]: event.currentTarget.checked })} />
    </label>;
  }
  return <>
    <div class="issue-layout-options">
      <Button class="button" aria-pressed={!props.display.board} onClick={() => props.change({ board: false })}>
        <Icon name="list" />List
      </Button>
      <Button class="button" aria-pressed={props.display.board} onClick={() => props.change({ board: true })}>
        <Icon name="grid" />Board
      </Button>
    </div>
    {select("grouping", "Grouping", groupings, "reverseGroups")}
    {select("subgroup", "Sub-grouping", groupings)}
    {select("ordering", "Ordering", orderings, "reverseOrder")}
    {toggle("recent", "Order completed by recency")}
    <hr class="context-separator" />
    {select("completed", "Completed issues", completedOptions)}
    {toggle("children", "Show sub-issues")}
  </>;
}

export function IssueToolbar(props: {
  planning: PlanningProps; display: IssueDisplay; change(patch: Partial<IssueDisplay>): void;
  filters: IssueFilters; filter(next: IssueFilters): void;
}) {
  const p = props.planning;
  const filtered = () => !!(props.filters.priority || props.filters.status || props.filters.label || p.milestoneId);
  return <div class="plan-actions issue-toolbar">
    <IssuePopup label="Filter issues" icon="filter-lines" active={filtered()}>
      <div class="issue-option"><span>Status</span>
        <SelectControl id="issue-filter-status" label="Filter status" value={props.filters.status} options={statuses}
          clearable placeholder="All" onChange={status => props.filter({ ...props.filters, status })} />
      </div>
      <div class="issue-option"><span>Priority</span>
        <SelectControl id="issue-filter-priority" label="Filter priority" value={props.filters.priority} options={priorities}
          clearable placeholder="All" onChange={priority => props.filter({ ...props.filters, priority })} />
      </div>
      <div class="issue-option"><span>Milestone</span>
        <SelectControl id="issue-filter-milestone" label="Filter milestone" value={p.milestoneId} clearable placeholder="All"
          options={milestoneChoices(p.plan)} sameWidth={false} onChange={p.filterMilestone} />
      </div>
      <div class="issue-option"><span>Label</span>
        <SelectControl id="issue-filter-label" label="Filter label" value={props.filters.label} clearable placeholder="All"
          options={labelChoices(p.plan.issues)}
          onChange={label => props.filter({ ...props.filters, label })} />
      </div>
      <Show when={filtered()}>
        <hr class="context-separator" />
        <Button class="button text-button" onClick={() => {
          props.filter({});
          if (p.milestoneId) p.filterMilestone();
        }}>Clear filters</Button>
      </Show>
    </IssuePopup>
    <IssuePopup label="Display options" icon="sliders">
      <DisplayOptions display={props.display} change={props.change} />
    </IssuePopup>
  </div>;
}
