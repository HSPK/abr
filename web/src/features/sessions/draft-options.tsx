import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { createMemo, createSignal, Show } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { closeDialog, openDialog, view } from "../../app/state.ts";
import { Button, Icon, Modal } from "../../components/index.ts";
import { createSelectGroup, Picker, SelectControl } from "../../components/select-control.tsx";
import { projectFolderName } from "../../domain/project-groups.ts";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";
import { activeDraft } from "./conversation-drafts.ts";
import { openNewSessionDialog } from "./create.tsx";
import { machineChoices, projectChoices } from "./project-choices.tsx";
import { AgentSelect } from "./agent-choice.tsx";
import "./draft-options.css";

const projectDialog = "draft-project-dialog";

export function DraftActions(props: { settings(): void }) {
  return <DropdownMenu placement="bottom-end" gutter={6} modal={false}>
    <DropdownMenu.Trigger class="button icon-button" aria-label="New session options" disabled={activeDraft()?.busy}>
      <Icon name="ellipsis" />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content class="context-menu" ref={stabilizeMenuPointer} aria-label="New session options">
        <DropdownMenu.Item class="context-item" onSelect={() => openDialog(projectDialog)}><Icon name="folder" />New project</DropdownMenu.Item>
        <DropdownMenu.Item class="context-item" onSelect={openNewSessionDialog}><Icon name="terminal" />Start session</DropdownMenu.Item>
        <DropdownMenu.Item class="context-item" onSelect={props.settings}><Icon name="settings" />Settings</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu>;
}

type DraftProps = { draft: NonNullable<ReturnType<typeof activeDraft>>; actions: ApplicationActions };

export function DraftFeedback(props: DraftProps) {
  const offline = () => !view.machine.all.some(machine => machine.connected && machine.id === props.draft.machineId);
  return <Show when={props.draft.error || (offline() && (props.draft.issue ? "Machine is offline." : "Choose an online machine."))}>
    {message => <div class="field-help" role="alert">{message()}
      <Show when={props.draft.uncertain}>
        <Button class="button text-button" onClick={() => props.actions.conversations.change({})}>Allow another launch</Button>
      </Show>
    </div>}
  </Show>;
}

export function DraftOptions(props: DraftProps) {
  const offlineDraft = () => !view.machine.all.some(machine => machine.id === props.draft.machineId && machine.connected);
  const machines = createMemo(() => machineChoices(view.machine.all, () => <Icon name="machines" />));
  const projects = createMemo(() => projectChoices(view.inventorySessions.filter(row => row.machineId === props.draft.machineId)));
  const change = (patch: Parameters<ApplicationActions["conversations"]["change"]>[0]) => props.actions.conversations.change(patch);
  const [directory, setDirectory] = createSignal("");
  const destination = createSelectGroup();
  return <div class="draft-options">
    <DraftFeedback {...props} />
    <div class="draft-destination" role="group" aria-label="Session destination">
      <SelectControl {...destination("draft-machine")} label="Machine" value={props.draft.machineId} options={machines()}
        placeholder="Machine" sameWidth={false} disabled={props.draft.busy}
        onChange={value => { if (value) change({ machineId: value, cwd: "", launcher: undefined }); }} />
      <Picker {...destination("draft-project")} label="Project" search="Find a project" icon="folder" disabled={props.draft.busy}
        placeholder={props.draft.cwd ? projectFolderName(props.draft.cwd) : "Home"} description={props.draft.cwd || "Workspace root"}
        options={[{ value: "new", label: "New project", icon: () => <Icon name="plus" /> },
          { value: "home", label: "Home", icon: () => <Icon name="folder" /> }, ...projects()]}
        value={props.draft.cwd ? projectKey(props.draft.machineId, props.draft.cwd) : "home"}
        onChange={value => {
          if (value === "new") return openDialog(projectDialog);
          const project = projects().find(option => option.value === value);
          if (project || value === "home") change({ cwd: project?.cwd ?? "" });
        }} />
      <AgentSelect {...destination("draft-agent")} machine={props.draft.machineId} request={props.actions.machineRequest}
        value={props.draft.native} change={native => change({ native })} disabled={props.draft.busy || offlineDraft()} />
      <Show when={props.draft.native?.agent !== "codex"}><SelectControl {...destination("draft-launcher")} label="Launch in" value={props.draft.launcher ?? "default"} sameWidth={false}
        options={[{ value: "default", label: "Default" }, { value: "tmux", label: "tmux" }, { value: "herdr", label: "Herdr" }]}
        disabled={props.draft.busy} onChange={value => change({ launcher: value === "tmux" || value === "herdr" ? value : undefined })} /></Show>
    </div>
    <Modal id={projectDialog} title="New project" class="form-dialog new-session-dialog" initialFocus="draft-directory">
      <form class="modal-form new-session-form" autocomplete="off" onSubmit={event => {
        event.preventDefault();
        const cwd = directory().trim();
        if (!cwd) return;
        change({ cwd });
        setDirectory("");
        closeDialog(projectDialog);
      }}>
        <div class="new-session-field">
          <label for="draft-directory">Working directory</label>
          <input id="draft-directory" required spellcheck={false} value={directory()} onInput={event => setDirectory(event.currentTarget.value)} />
          <p class="field-help">Choose an existing directory on {machines().find(m => m.value === props.draft.machineId)?.label}.
            The project appears when you start its first session.</p>
        </div>
        <div class="launch-actions"><Button type="submit" class="button primary" disabled={!directory().trim()}>Use directory</Button></div>
      </form>
    </Modal>
  </div>;
}
