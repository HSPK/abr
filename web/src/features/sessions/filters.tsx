import { For, Show, createMemo } from "solid-js";
import { Portal } from "solid-js/web";
import { Button, Icon } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import { SelectControl } from "../../components/select-control.tsx";
import type { ApplicationActions } from "../../app/contracts.ts";
import { sessionAgeLabels } from "../../domain/session-recency.ts";

const statuses = [
  { value: "all", label: "All", icon: "grid" },
  { value: "working", label: "Working", icon: "working" },
  { value: "attention", label: "Attention", icon: "notifications" },
  { value: "offline", label: "Offline", icon: "offline" },
] as const;

export function SessionFilters(props: { onChange: ApplicationActions["setSessionFilter"] }) {
  // Inventory refreshes replace the tags array even when the choices haven't changed.
  const tags = createMemo(() => [...view.registry.tags], [], {
    equals: (previous, next) => previous.length === next.length && previous.every((tag, index) => tag === next[index]),
  });
  return <Portal><section id="registry-options" class="session-filters" role="dialog" aria-label="Session filters" hidden={!view.filtersOpen}>
    <div class="filter-heading-row">
      <h2 class="filter-heading">Sort &amp; filter</h2>
      <Button id="starred-filter" class="filter-starred-toggle" aria-label="Only starred sessions" aria-pressed={Boolean(view.registry.starredOnly)}>
        <Icon name="star" /><span>Starred</span>
      </Button>
    </div>
    <div id="status-filters" class="status-filters" role="group" aria-label="Filter session status">
      <For each={statuses}>{status => <Button data-status={status.value} aria-pressed={view.registry.status === status.value}>
        <Icon name={status.icon} /><span class="filter-status-label">{status.label}</span><span id={`filter-${status.value}`} class="filter-status-count">{view.registry.counts[status.value] ?? 0}</span>
      </Button>}</For>
    </div>
    <div class="registry-filters">
      <div class="session-filter-field"><label for="session-sort">Sort by</label>
        <SelectControl id="session-sort" label="Sort sessions by" value={view.registry.sort}
          options={[{ value: "manual", label: "Default order" }, { value: "updated", label: "Last updated" }]}
          onChange={value => props.onChange("sort", value)} disabled={!view.filtersOpen}
          popupOwner="registry-options" contentClass="session-filter-select-menu" />
      </div>
      <div class="session-filter-field"><label for="age-filter">Updated</label>
        <SelectControl id="age-filter" label="Filter by history update" value={view.registry.age}
          options={Object.entries(sessionAgeLabels).map(([value, label]) => ({ value, label }))}
          onChange={value => props.onChange("age", value)} disabled={!view.filtersOpen}
          popupOwner="registry-options" contentClass="session-filter-select-menu" />
      </div>
      <div class="session-filter-field"><label for="machine-filter">Machine</label>
        <SelectControl id="machine-filter" label="Filter by machine" value={view.registry.machineId ?? "all"}
          options={[{ value: "all", label: "All machines" }, ...view.registry.machines.map(machine => ({ value: machine.id, label: machine.label }))]}
          onChange={value => props.onChange("machine", value)} disabled={!view.filtersOpen}
          popupOwner="registry-options" contentClass="session-filter-select-menu" />
      </div>
      <Show when={tags().length || view.registry.scopes.tag}><div class="session-filter-field"><label for="tag-filter">Tag</label>
        <SelectControl id="tag-filter" label="Filter by tag" value={view.registry.scopes.tag ?? ""}
          options={[{ value: "", label: "All tags" }, ...tags().map(tag => ({ value: tag, label: tag }))]}
          onChange={value => props.onChange("tag", value)} disabled={!view.filtersOpen}
          popupOwner="registry-options" contentClass="session-filter-select-menu" />
      </div></Show>
    </div>
    <Button id="reset-filters" class="button text-button compact" hidden={!view.registry.activeFilters}>Reset filters</Button>
  </section></Portal>;
}
