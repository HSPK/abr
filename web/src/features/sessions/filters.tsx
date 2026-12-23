import { For, Show, createMemo } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { ActiveFilterChips, RemovableChip } from "../../components/chips.tsx";
import { FilterMenu, type FilterField } from "../../components/filter-menu.tsx";
import { setView, view } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { sessionAgeLabels } from "../../domain/session-recency.ts";
import { sameOrder } from "../../shared/inventory-reorder.ts";
import { priorities, statuses } from "../projects/issues-fields.tsx";
import { issueScopes } from "./issue-inventory.tsx";

const sessionStatuses = [
  { value: "all", label: "All", icon: "grid" },
  { value: "working", label: "Working", icon: "working" },
  { value: "attention", label: "Attention", icon: "notifications" },
  { value: "offline", label: "Offline", icon: "offline" },
] as const;

export function SessionFilters(props: { onChange: ApplicationActions["setSessionFilter"]; labels: string[] }) {
  const settings = view.issueSidebar;
  const labels = createMemo(() => settings.active ? props.labels : [], [], { equals: sameOrder });
  const fields = createMemo<FilterField[]>(() => {
    const machines = [{ value: "all", label: "All machines" }, ...view.registry.machines.map(m => ({ value: m.id, label: m.label }))];
    if (settings.active) {
      const change = (key: "status" | "priority" | "sort" | "machine" | "label") => (value: string) =>
        setView("issueSidebar", { [key]: value, scroll: 0 });
      return [
        { id: "sidebar-issue-status", name: "Status", label: "Filter issues by status", icon: "filter-status", value: settings.status,
          options: [{ value: "Open", label: "Open issues" }, { value: "All", label: "All statuses" }, ...statuses], change: change("status") },
        { id: "sidebar-issue-priority", name: "Priority", label: "Filter issues by priority", icon: "priority", value: settings.priority,
          options: [{ value: "All", label: "All priorities" }, ...priorities], change: change("priority") },
        ...(!labels().length && !settings.label ? [] : [{ id: "sidebar-issue-label", name: "Labels", label: "Filter issues by label",
          icon: "label", value: settings.label, options: [{ value: "", label: "All labels" }, ...labels().map(label => ({ value: label, label }))],
          change: change("label") }]),
        { id: "sidebar-issue-machine", name: "Machine", label: "Filter issues by machine", icon: "machines", value: settings.machine,
          options: machines, change: change("machine") },
        { id: "sidebar-issue-sort", name: "Sort by", label: "Sort issues by", icon: "sort-order", value: settings.sort,
          options: ["Priority", "Issue ID", "Title"].map(label => ({ value: label, label })), change: change("sort") },
      ];
    }
    return [
      { id: "status-filter", menuId: "status-filters", name: "Status", label: "Filter session status", icon: "filter-status",
        value: view.registry.status, keywords: sessionStatuses.map(status => status.label),
        options: sessionStatuses.map(({ value, label, icon }) => ({
          value, label, icon: () => <Icon name={icon} />,
          suffix: () => <small id={`filter-${value}`} data-status={value}>{view.registry.counts[value] ?? 0}</small>,
        })), change: value => props.onChange("status", value) },
      { id: "age-filter", name: "Updated", label: "Filter by history update", icon: "clock", value: view.registry.age,
        options: Object.entries(sessionAgeLabels).map(([value, label]) => ({ value, label })), change: value => props.onChange("age", value) },
      { id: "machine-filter", name: "Machine", label: "Filter by machine", icon: "machines", value: view.registry.machineId ?? "all",
        options: machines, change: value => props.onChange("machine", value) },
      ...(!view.registry.tags.length && !view.registry.scopes.tag ? [] : [{ id: "tag-filter", name: "Tag", label: "Filter by tag",
        icon: "label", value: view.registry.scopes.tag, options: [{ value: "", label: "All tags" },
          ...view.registry.tags.map(label => ({ value: label, label }))], change: (value: string) => props.onChange("tag", value) }]),
      { id: "session-sort", name: "Sort by", label: "Sort sessions by", icon: "sort-order", value: view.registry.sort,
        options: [{ value: "manual", label: "Default order" }, { value: "updated", label: "Last updated" }], change: value => props.onChange("sort", value) },
    ];
  });
  const star = <Button id="starred-filter" class="context-item" aria-label="Only starred sessions"
    aria-pressed={Boolean(view.registry.starredOnly)} onClick={() => props.onChange("starred")}>
    <Icon name="star" />Starred<Show when={view.registry.starredOnly}><Icon name="check" /></Show>
  </Button>;
  const menu = <FilterMenu id="registry-options" triggerId="filter-toggle" label={settings.active ? "Issue filters" : "Session filters"}
    open={view.filtersOpen} dismiss={() => setView("filtersOpen", false)} fields={fields()}
    extra={settings.active ? undefined : { name: "Starred", row: star }}
    filtered={!!(settings.active ? issueScopes().length : view.registry.activeFilters)} resetId="reset-filters" reset={() => {
      if (settings.active) setView("issueSidebar", { status: "Open", priority: "All", label: "", machine: "all", query: "", scroll: 0 });
      else props.onChange("reset");
    }}>
    <For each={["Sessions", "Issues"]}>{name => {
      const selected = () => settings.active === (name === "Issues");
      return <Button class="context-item filter-mode" aria-pressed={selected()}
        onClick={() => setView("issueSidebar", "active", name === "Issues")}>
        <Icon name={name === "Issues" ? "issue" : "messages"} />{name}<Show when={selected()}><Icon name="check" /></Show>
      </Button>;
    }}</For>
  </FilterMenu>;
  return <>
    {menu}
    <ActiveFilterChips id="active-filters" label="Active session filters" hidden={settings.active || !view.registry.activeFilters}>
      <For each={["status", "starred", "age", "machine", "tag"] as const}>{name =>
        <div id={`${name}-scope`} class={`filter-scope ${name}-scope`} hidden={!view.registry.scopes[name]}>
          <RemovableChip variant="filter" id={`clear-${name}-filter`} label={`Clear ${name} filter`}
            returnFocusId="filter-toggle" onRemove={() => props.onChange(name, name === "tag" ? "" : "all")}>
            <Show when={name === "status"}><Icon name={view.registry.status === "attention" ? "notifications" : view.registry.status} /></Show>
            <Show when={name === "starred"}><Icon name="star" /></Show>
            <span id={`${name}-scope-label`}>{view.registry.scopes[name]}</span>
          </RemovableChip>
        </div>
      }</For>
    </ActiveFilterChips>
  </>;
}
