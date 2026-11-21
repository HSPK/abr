import { For, Show, createSignal } from "solid-js";
import { Tabs } from "@kobalte/core/tabs";
import { Button, Icon, Modal } from "../../components/index.tsx";
import { SelectControl } from "../../components/select-control.tsx";
import { closeDialog, openDialog } from "../../app/state.ts";
import { commandId } from "../../shared/command-id.ts";
import { boardTabLabels, boardTabTypes, boardTabNameSchema, MAX_BOARD_TABS, type BoardWorkspace, type BoardTabType } from "./tabs.ts";
import { BoardPopover } from "./popover.tsx";

export function BoardTabBar(props: {
  workspace: BoardWorkspace;
  add(id: string, type: BoardTabType, name: string): void;
  rename(name: string): void; remove(): void;
}) {
  const [editing, setEditing] = createSignal(false);
  const [type, setType] = createSignal<BoardTabType>("custom");
  const [name, setName] = createSignal("Custom");
  const [error, setError] = createSignal("");
  function edit(rename = false) {
    setEditing(rename); setError("");
    const active = props.workspace.tabs.find(tab => tab.id === props.workspace.activeId)!;
    setType(rename ? active.type : "custom");
    setName(rename ? active.name : "Custom");
    openDialog("board-tab-dialog");
  }
  function submit(event: SubmitEvent) {
    event.preventDefault();
    const parsed = boardTabNameSchema.safeParse(name());
    if (!parsed.success) { setError(parsed.error.issues[0].message); return; }
    if (editing()) props.rename(parsed.data);
    else {
      if (props.workspace.tabs.length >= MAX_BOARD_TABS) { setError(`Up to ${MAX_BOARD_TABS} board tabs can be saved.`); return; }
      let id: string;
      try { id = commandId(); }
      catch { setError("Secure tab IDs are unavailable. Use a secure browser connection."); return; }
      props.add(id, type(), parsed.data);
    }
    closeDialog("board-tab-dialog");
  }
  return <>
    <Tabs.List class="board-tabs" aria-label="Board tabs">
      <For each={props.workspace.tabs}>{tab =>
        <Tabs.Trigger value={tab.id} class="board-tab" title={tab.name}>{tab.name}</Tabs.Trigger>
      }</For>
    </Tabs.List>
    <Button class="button icon-button board-add-tab" aria-label="New board tab"
      title={props.workspace.tabs.length >= MAX_BOARD_TABS ? `Limit of ${MAX_BOARD_TABS} board tabs reached` : "New board tab"}
      disabled={props.workspace.tabs.length >= MAX_BOARD_TABS} onClick={() => edit()}><Icon name="plus" /></Button>
    <BoardPopover label="Tab actions" icon="more" dismissOnAction>
      <div class="board-option-actions">
        <Button class="button" onClick={() => edit(true)}>Rename tab</Button>
        <Button class="button" disabled={props.workspace.activeId === "projects"} onClick={props.remove}>Remove tab</Button>
      </div>
    </BoardPopover>
    <Modal id="board-tab-dialog" titleId="board-tab-title" title={editing() ? "Rename board tab" : "New board tab"} initialFocus="board-tab-name" class="board-tab-dialog">
      <form class="board-tab-form" onSubmit={submit}>
        <Show when={!editing()}>
          <label for="board-tab-type">Type</label>
          <SelectControl id="board-tab-type" label="Board tab type" value={type()}
            options={boardTabTypes.map(value => ({ value, label: boardTabLabels[value] }))}
            onChange={value => {
              const next = boardTabTypes.find(type => type === value);
              if (!next) return;
              if (name() === boardTabLabels[type()]) setName(boardTabLabels[next]);
              setType(next);
            }} />
        </Show>
        <label for="board-tab-name">Name</label>
        <input id="board-tab-name" value={name()} maxLength={64} autocomplete="off" aria-invalid={Boolean(error())}
          aria-describedby={error() ? "board-tab-error" : undefined} onInput={event => { setName(event.currentTarget.value); setError(""); }} />
        <Show when={error()}><p id="board-tab-error" class="field-help" role="alert">{error()}</p></Show>
        <div class="board-tab-actions">
          <Button class="button" type="button" onClick={() => closeDialog("board-tab-dialog")}>Cancel</Button>
          <Button class="button secondary" type="submit">{editing() ? "Save tab" : "Create tab"}</Button>
        </div>
      </form>
    </Modal>
  </>;
}
