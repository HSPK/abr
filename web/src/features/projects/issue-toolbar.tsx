import { Popover } from "@kobalte/core/popover";
import { batch, createMemo, createSignal, type JSX } from "solid-js";
import { Button, Icon, PopoverTrigger } from "../../components/index.ts";
import { DeferredSelect } from "../../components/select-control.tsx";
import { FilterMenu, type FilterField } from "../../components/filter-menu.tsx";
import { completedOptions, groupings, orderings, type IssueDisplay, type IssueFilters } from "./issue-view.ts";
import { labelChoices, priorities, statuses } from "./issues-fields.tsx";
import { milestoneChoices } from "./milestones.tsx";
import type { PlanningProps } from "./plan.ts";
import "./issue-toolbar.css";

function IssuePopup(props: { label: string; icon: string; children: JSX.Element }) {
  return <Popover modal={false} preventScroll={false} placement="bottom-end" gutter={6} fitViewport overflowPadding={8}>
    <PopoverTrigger class="button chip icon-button" title={props.label} aria-label={props.label}>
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

const displayChoices = {
  grouping: choices(groupings),
  ordering: choices(orderings),
  completed: choices(completedOptions),
};

function DisplayOptions(props: { display: IssueDisplay; change(patch: Partial<IssueDisplay>): void }) {
  const board = createMemo(() => props.display.board);
  const grouping = createMemo(() => props.display.grouping);
  const grouped = () => grouping() !== "No grouping";
  function select(key: keyof typeof displayChoices | "subgroup", label: string, direction?: "reverseGroups" | "reverseOrder") {
    const selected = key === "grouping" ? grouping : createMemo(() => props.display[key]);
    return <div class="issue-option">
      <span>{label}</span>
      {direction && <Button class="button icon-button" aria-label={`Reverse ${label.toLowerCase()}`}
        aria-pressed={props.display[direction]} disabled={key === "grouping" && !grouped()}
        onClick={() => props.change({ [direction]: !props.display[direction] })}>
        <Icon name={key === "grouping" ? "sort-groups" : "sort-order"} />
      </Button>}
      <DeferredSelect showLabel id={`issue-view-${key}`} label={label} value={selected()}
        disabled={key === "subgroup" && !grouped()} options={key === "subgroup"
          ? displayChoices.grouping.filter(({ value }) => value !== grouping() || value === "No grouping")
          : displayChoices[key]} sameWidth={false}
        onChange={value => props.change({ [key]: value })} />
    </div>;
  }
  function toggle(key: "children" | "recent", label: string) {
    const checked = createMemo(() => props.display[key]);
    return <label class="issue-option">{label}
      <input type="checkbox" role="switch" checked={checked()}
        onChange={event => props.change({ [key]: event.currentTarget.checked })} />
    </label>;
  }
  return <>
    <div class="issue-layout-options">
      <Button class="button" aria-pressed={!board()} onClick={() => props.change({ board: false })}>
        <Icon name="list" />List
      </Button>
      <Button class="button" aria-pressed={board()} onClick={() => props.change({ board: true })}>
        <Icon name="grid" />Board
      </Button>
    </div>
    {select("grouping", "Grouping", "reverseGroups")}
    {select("subgroup", "Sub-grouping")}
    {select("ordering", "Ordering", "reverseOrder")}
    {toggle("recent", "Order completed by recency")}
    <hr class="context-separator" />
    {select("completed", "Completed issues")}
    {toggle("children", "Show sub-issues")}
  </>;
}

export function IssueToolbar(props: {
  planning: PlanningProps; display: IssueDisplay; change(patch: Partial<IssueDisplay>): void;
  filters: IssueFilters; filter(next: IssueFilters): void;
}) {
  const p = props.planning;
  const [open, setOpen] = createSignal(false);
  const filtered = createMemo(() => !!(props.filters.priority || props.filters.status || props.filters.label || p.milestoneId));
  const fields = createMemo<FilterField[]>(() => {
    if (!open()) return [];
    function field(key: keyof IssueFilters | "milestone", name: string, icon: string, options: FilterField["options"]): FilterField {
      const selected = createMemo(() => (key === "milestone" ? p.milestoneId : props.filters[key]) ?? "");
      return {
        id: `issue-filter-${key}`, name, icon, label: `Filter ${key}`, showSelectedIcon: true,
        get value() { return selected(); },
        options: [{ value: "", label: "All" }, ...options],
        change: value => {
          if (key === "milestone") p.filterMilestone(value || undefined);
          else props.filter({ ...props.filters, [key]: value || undefined });
        },
      };
    }
    return [
      field("status", "Status", "filter-status", statuses),
      field("priority", "Priority", "priority", priorities),
      field("milestone", "Milestone", "milestone", milestoneChoices(p.plan)),
      field("label", "Label", "label", labelChoices(p.plan.issues)),
    ];
  });
  return <div class="plan-actions issue-toolbar">
    <Button id="issue-filter-toggle" class="button chip icon-button" title="Filter issues" aria-label="Filter issues"
      aria-haspopup="dialog" aria-controls="issue-filters" aria-expanded={open()} data-active={filtered()}
      onClick={() => setOpen(value => !value)}><Icon name="filter-lines" /></Button>
    <FilterMenu id="issue-filters" triggerId="issue-filter-toggle" label="Filter issues" open={open()} dismiss={() => setOpen(false)}
      fields={fields()} filtered={filtered()} resetLabel="Clear filters" reset={() => batch(() => {
        props.filter({});
        if (p.milestoneId) p.filterMilestone();
      })} />
    <IssuePopup label="Display options" icon="sliders">
      <DisplayOptions display={props.display} change={props.change} />
    </IssuePopup>
  </div>;
}
