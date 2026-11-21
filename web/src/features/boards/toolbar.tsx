import { For, Show } from "solid-js";
import { Button, Icon } from "../../components/index.tsx";
import { SelectControl } from "../../components/select-control.tsx";
import { boardStates, boardStateLabels, type BoardPreferences } from "./preferences.ts";
import { BoardPopover } from "./popover.tsx";
import { BoardTabBar } from "./tab-bar.tsx";
import type { BoardWorkspace, BoardTabType } from "./tabs.ts";

export function BoardToolbar(props: {
  preferences: BoardPreferences; workspace: BoardWorkspace;
  addTab(id: string, type: BoardTabType, name: string): void; renameTab(name: string): void; removeTab(): void;
  change(patch: Partial<BoardPreferences>): void; reset(): void; collapse(value: boolean): void;
}) {
  const p = () => props.preferences;
  return <header class="boards-heading">
      <label class="board-search"><span class="visually-hidden">Search board</span>
        <Icon name="search" /><input type="search" placeholder="Search…" value={p().query} maxLength={512}
          onInput={event => props.change({ query: event.currentTarget.value })} /></label>
    <BoardTabBar workspace={props.workspace} add={props.addTab} rename={props.renameTab} remove={props.removeTab} />
    <div class="board-layout-switch" role="group" aria-label="Board layout shortcuts">
      <For each={[{ value: "grid", label: "Grid view", icon: "grid" }, { value: "list", label: "List view", icon: "menu" },
        { value: "columns", label: "Status columns view", icon: "sidebar" }] as const}>{item =>
        <Button class="button icon-button" aria-label={item.label} title={item.label} aria-pressed={p().layout === item.value}
          onClick={() => props.change({ layout: item.value })}><Icon name={item.icon} /></Button>
      }</For>
    </div>
    <BoardPopover label="Board options" icon="settings" active={p().status !== "all" || p().starredOnly}>
    <div class="board-option-fields">
      <span>Layout</span>
      <SelectControl id="board-layout" label="Board layout" value={p().layout}
        options={[{ value: "grid", label: "Grid" }, { value: "list", label: "List" }, { value: "columns", label: "Status columns" }]}
        onChange={value => { if (value === "grid" || value === "list" || value === "columns") props.change({ layout: value }); }} />
      <span>Group</span><SelectControl id="board-grouping" label="Group sessions" value={p().grouping}
        options={[{ value: "project", label: "By project" }, { value: "machine", label: "By machine" }, { value: "none", label: "No grouping" }]}
        onChange={value => { if (value === "project" || value === "machine" || value === "none") props.change({ grouping: value }); }} />
      <span>Sort</span><SelectControl id="board-sort" label="Sort sessions" value={p().sort}
        options={[{ value: "manual", label: "Manual order" }, { value: "starred", label: "Starred first" },
          { value: "updated", label: "Updated" }, { value: "name", label: "Name" }]}
        onChange={value => { if (value === "manual" || value === "starred" || value === "updated" || value === "name")
          props.change({ sort: value, direction: value === "name" ? "asc" : "desc" }); }} />
    </div>
    <div class="board-option-toggles">
      <Show when={p().sort === "name" || p().sort === "updated"}>
        <Button class="button" aria-label="Reverse sort direction" onClick={() => props.change({ direction: p().direction === "asc" ? "desc" : "asc" })}>
          {p().direction === "asc" ? "Ascending" : "Descending"}
        </Button>
      </Show>
    </div>
    <div class="board-option-fields"><span>Status</span><SelectControl id="board-status" label="Filter status" value={p().status}
        options={[{ value: "all", label: "All statuses" }, ...boardStates.map(value => ({ value, label: boardStateLabels[value] }))]}
        onChange={value => { const status = value === "all" ? "all" : boardStates.find(state => state === value);
          if (status) props.change({ status }); }} /></div>
    <div class="board-option-toggles">
      <Button class="button" aria-pressed={p().starredOnly} onClick={() => props.change({ starredOnly: !p().starredOnly })}><Icon name="star" />Starred only</Button>
      <Button class="button" aria-pressed={p().statusGroups || p().layout === "columns"} disabled={p().layout === "columns"}
        onClick={() => props.change({ statusGroups: !p().statusGroups })}>Group by status</Button>
      <Show when={p().statusGroups || p().layout === "columns"}>
        <Button class="button" aria-pressed={p().showEmptyGroups}
          onClick={() => props.change({ showEmptyGroups: !p().showEmptyGroups })}>Show empty groups</Button>
      </Show>
      <Show when={p().query || p().status !== "all" || p().starredOnly}>
        <Button class="button" onClick={() => props.change({ query: "", status: "all", starredOnly: false })}>Clear filters</Button>
      </Show>
    </div>
    <div class="board-display-controls" role="group" aria-label="Board display">
      <label>Default width <input type="range" min="260" max="600" step="20" value={p().cardWidth}
        aria-label="Card width" onInput={event => props.change({ cardWidth: event.currentTarget.valueAsNumber })} /><output>{p().cardWidth}px</output></label>
      <label>History height <input type="range" min="100" max="640" step="20" value={p().cardHeight}
        aria-label="Default conversation height" onInput={event => props.change({ cardHeight: event.currentTarget.valueAsNumber })} /><output>{p().cardHeight}px</output></label>
    </div>
    <div class="board-option-actions">
      <Button class="button" onClick={() => props.collapse(true)}>Collapse all cards</Button>
      <Button class="button" onClick={() => props.collapse(false)}>Restore all cards</Button>
      <Button class="button" onClick={props.reset}>Reset board view</Button>
    </div>
    </BoardPopover>
  </header>;
}
