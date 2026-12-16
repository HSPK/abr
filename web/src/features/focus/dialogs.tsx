import { Show, createMemo, createSignal } from "solid-js";
import type { FocusOperation } from "../../../../src/protocol/focus-protocol.ts";
import { view, closeDialog } from "../../app/state.ts";
import { Modal } from "../../components/modal.tsx";
import { SelectControl } from "../../components/select-control.tsx";
import { commandId } from "../../shared/command-id.ts";
import type { FocusData } from "./document.ts";

function shortDir(cwd: string) {
  const parts = cwd.replace(/\/+$/, "").split("/").filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

export function TaskDialog(props: { data: FocusData; session: string; done(id: string): void }) {
  const [pick, choose] = createSignal(""), [title, setTitle] = createSignal(""), [parent, setParent] = createSignal("");
  const revision = props.data.doc().revision;
  const taskOptions = createMemo(() => props.data.doc().tasks.map(t => ({
    value: t.id,
    label: t.title,
    disabled: Boolean(props.session) && props.data.doc().links.some(l => l.taskId === t.id && l.sessionId === props.session),
  })));

  return <Modal id="focus-task-dialog" title={props.session ? "Add session to Focus task" : "New task"}>
    <form class="focus-form modal-form" onSubmit={async e => {
      e.preventDefault();
      const id = pick() || commandId(), ops: FocusOperation[] = [];
      if (!pick()) ops.push({ type: "add_task", task: { id, title: title(), parentId: parent() || undefined } });
      if (props.session) {
        ops.push({ type: "link_session", taskId: id, link: { id: commandId(), sessionId: props.session } });
      }
      if (await props.data.commit(ops, revision)) { closeDialog("focus-task-dialog"); props.done(id); }
    }}>
      <Show when={props.session}>
        <div class="focus-dialog-target">{view.spaces.sessions.find(s => s.id === props.session)?.title ?? props.session}</div>
        <div class="focus-form-field">
          <label for="focus-attach-task">Focus task</label>
          <SelectControl id="focus-attach-task" label="Focus task" placeholder="Create new task…" clearable
            value={pick() || undefined} options={taskOptions()} onChange={v => choose(v ?? "")} />
        </div>
      </Show>
      <Show when={!pick()}>
        <div class="focus-form-field">
          <label for="focus-new-title">New task title</label>
          <input id="focus-new-title" required maxLength={256} placeholder="e.g. Qwen3.8 reward tuning" value={title()} onInput={e => setTitle(e.currentTarget.value)} />
        </div>
        <Show when={props.data.doc().tasks.length > 0}>
          <div class="focus-form-field">
            <label for="focus-new-parent">Parent task</label>
            <SelectControl id="focus-new-parent" label="Parent task" placeholder="No parent" clearable
              value={parent() || undefined} options={props.data.doc().tasks.map(t => ({ value: t.id, label: t.title }))}
              onChange={v => setParent(v ?? "")} />
          </div>
        </Show>
      </Show>
      <Show when={props.data.error()}><p class="focus-alert" role="alert">{props.data.error()}</p></Show>
      <div class="focus-dialog-footer">
        <button class="button primary" disabled={props.data.writing() || (!pick() && !title().trim())}>
          {props.session ? "Attach session" : "Create task"}
        </button>
      </div>
    </form>
  </Modal>;
}

export function CoordinatorDialog(props: { data: FocusData; openSession?(id: string): void }) {
  const [binding, setBinding] = createSignal(""), [machine, setMachine] = createSignal(""), [cwd, setCwd] = createSignal("");
  const [launcher, setLauncher] = createSignal("tmux");
  const c = () => props.data.doc().coordinator;
  const autoApply = () => props.data.doc().preferences.autoApply;
  const bound = () => view.spaces.sessions.find(s => s.id === c().sessionId && s.generation === c().generation);
  const tone = () => !c().enabled ? "paused" : c().lastError ? "blocked" : c().syncing ? "doing" : bound()?.connected ? "done" : "decision";
  const sessionOptions = createMemo(() => view.spaces.sessions
    .filter(s => s.connected && s.machineConnected && s.focusTools)
    .map(s => ({ value: JSON.stringify([s.id, s.generation]), label: s.title, detail: `${s.machineName} · ${shortDir(s.cwd)}` })));
  const machineOptions = createMemo(() => view.registry.machines.map(m => ({ value: m.id, label: m.label })));
  const launcherOptions = [{ value: "tmux", label: "tmux" }, { value: "herdr", label: "Herdr" }];

  return <Modal id="focus-coordinator-dialog" title="Focus Coordinator">
    <div class="focus-form modal-form focus-coord-dialog">
      <p class="focus-dialog-lead">
        {autoApply()
          ? "Reads recent conversations, preferences, and memory to keep tasks and session links updated."
          : "Reads recent conversations, preferences, and memory to propose updates for your review."}
      </p>
      <div class="focus-coord-status">
        <span class="focus-dot" data-tone={tone()} />
        <span>{!c().enabled ? "Off" : c().syncing ? "Sync in progress" : bound()?.connected ? `Bound to ${bound()!.title}` :
          c().generation ? "Disconnected" : "Waiting for registration"}</span>
        <Show when={c().lastSyncAt}><small>{new Date(c().lastSyncAt!).toLocaleString()}</small></Show>
      </div>
      <Show when={c().lastError}><p class="focus-alert" role="alert">{c().lastError}</p></Show>
      <div class="focus-form-field">
        <label for="focus-coord-session">Bind a connected session</label>
        <SelectControl id="focus-coord-session" label="Bind a connected session" placeholder="Choose session…"
          value={binding() || undefined} options={sessionOptions()} onChange={v => setBinding(v ?? "")} />
      </div>
      <div class="focus-actions">
        <button class="button primary compact" disabled={!binding() || props.data.writing()} onClick={() => {
          const [sessionId, generation] = JSON.parse(binding()) as [string, string];
          void props.data.post("/coordinator", { action: "bind", sessionId, generation });
        }}>Bind session</button>
        <Show when={c().enabled}>
          <button class="button secondary compact" disabled={!bound()?.connected || c().syncing || props.data.writing()}
            onClick={() => void props.data.post("/sync", {})}>Sync now</button>
          <Show when={bound()?.connected && props.openSession}>
            <button type="button" class="button secondary compact" onClick={() => {
              closeDialog("focus-coordinator-dialog");
              props.openSession!(bound()!.id);
            }}>Open session</button>
          </Show>
          <Show when={c().syncing}>
            <button type="button" class="button secondary compact" disabled={props.data.writing()}
              onClick={() => void props.data.post("/coordinator", { action: "reset_sync" })}>Reset sync</button>
          </Show>
          <button class="button secondary compact" disabled={props.data.writing()}
            onClick={() => void props.data.post("/coordinator", { action: "disable" })}>Disable</button>
        </Show>
      </div>
      <details class="focus-disclosure">
        <summary>Start a new background session</summary>
        <form class="focus-subform" onSubmit={e => {
          e.preventDefault();
          if (!machine()) return;
          void props.data.post("/coordinator", { action: "start", machineId: machine(), cwd: cwd().trim() || undefined, launcher: launcher() });
        }}>
          <div class="focus-form-field">
            <label for="focus-coord-machine">Machine</label>
            <SelectControl id="focus-coord-machine" label="Machine" placeholder="Choose machine…"
              value={machine() || undefined} options={machineOptions()} onChange={v => setMachine(v ?? "")} />
          </div>
          <div class="focus-form-field">
            <label for="focus-coord-launcher">Launcher</label>
            <SelectControl id="focus-coord-launcher" label="Launcher" value={launcher()} options={launcherOptions}
              onChange={v => setLauncher(v ?? "tmux")} />
          </div>
          <div class="focus-form-field">
            <label for="focus-coord-cwd">Working directory</label>
            <input id="focus-coord-cwd" value={cwd()} placeholder="Machine workspace" maxLength={4096} onInput={e => setCwd(e.currentTarget.value)} />
          </div>
          <div class="focus-dialog-footer">
            <button class="button secondary compact" disabled={!machine() || props.data.writing()}>Start coordinator</button>
          </div>
        </form>
      </details>
      <Show when={props.data.error()}><p class="focus-alert" role="alert">{props.data.error()}</p></Show>
    </div>
  </Modal>;
}
