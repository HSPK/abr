import { For } from "solid-js";
import { Button } from "../../components/index.tsx";
import { view } from "../../app/state.ts";

const statuses = [
  { value: "all", label: "All" },
  { value: "working", label: "Working" },
  { value: "attention", label: "Attention" },
  { value: "offline", label: "Offline" },
] as const;

export function SessionFilters() {
  return <section id="registry-options" class="session-filters" aria-label="Session filters" hidden={!view.filtersOpen}>
    <div id="status-filters" class="status-filters" role="group" aria-label="Filter session status">
      <For each={statuses}>{status => <Button data-status={status.value} aria-pressed={view.registry.status === status.value}>
        <span>{status.label}</span><span id={`filter-${status.value}`}>{view.registry.counts[status.value] ?? 0}</span>
      </Button>}</For>
    </div>
    <div class="registry-filters">
      <label><span>Machine</span><select id="machine-filter">
        <option value="all">All machines</option>
        <For each={view.registry.machines}>{machine => <option value={machine.id}>{machine.label}</option>}</For>
      </select></label>
      <label><span>Tag</span><select id="tag-filter" disabled={!view.registry.tags.length}>
        <option value="">All tags</option>
        <For each={view.registry.tags}>{tag => <option value={tag}>{tag}</option>}</For>
      </select></label>
    </div>
    <Button id="reset-filters" class="button text-button compact" disabled={!view.registry.activeFilters}>Reset filters</Button>
  </section>;
}
