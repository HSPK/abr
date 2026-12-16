import { Show, createEffect, createMemo, createSignal, on } from "solid-js";
import type { FocusTask } from "../../../../src/protocol/focus-protocol.ts";
import { closeDialog, view } from "../../app/state.ts";
import { Modal } from "../../components/modal.tsx";
import { SearchSelectControl } from "../../components/select-control.tsx";
import { commandId } from "../../shared/command-id.ts";
import type { FocusData } from "./document.ts";
import { compareFocusSessions } from "./sessions.tsx";

function shortDir(cwd: string) {
  const parts = cwd.replace(/\/+$/, "").split("/").filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

export function LinkSessionDialog(props: {
  task: FocusTask;
  data: FocusData;
  onLinked(sessionId: string): void;
}) {
  const [selected, setSelected] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");

  const currentTaskId = createMemo(() => props.task.id);
  createEffect(on(currentTaskId, () => {
    setSelected("");
    setError("");
  }, { defer: true }));

  const options = createMemo(() => {
    const doc = props.data.doc();
    const linkedHere = new Set(doc.links.filter(l => l.taskId === props.task.id).map(l => l.sessionId));
    return view.spaces.sessions
      .filter(s => s.connected && s.id !== doc.coordinator.sessionId && !linkedHere.has(s.id))
      .sort((a, b) => compareFocusSessions(a, b, a.id, b.id))
      .map(s => ({
        value: s.id,
        label: s.title,
        detail: `${s.machineName} · ${shortDir(s.cwd)}`,
      }));
  });

  async function submit(e: Event) {
    e.preventDefault();
    const sid = selected();
    if (!sid) { setError("Choose a session to link."); return; }
    setBusy(true);
    setError("");
    try {
      const ok = await props.data.commit([{
        type: "link_session",
        taskId: props.task.id,
        link: { id: commandId(), sessionId: sid },
      }]);
      if (ok) {
        closeDialog("focus-link-session-dialog");
        props.onLinked(sid);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not link session.");
    } finally {
      setBusy(false);
    }
  }

  return <Modal id="focus-link-session-dialog" title={`Link session — ${props.task.title}`}>
    <form class="focus-form modal-form" onSubmit={submit}>
      <div class="focus-form-field">
        <label for="focus-link-session-select">Session</label>
        <SearchSelectControl id="focus-link-session-select" label="Session" placeholder="Search connected sessions…"
          value={selected() || undefined} options={options()} onChange={setSelected} />
      </div>
      <Show when={options().length === 0}>
        <p class="focus-empty-note">All connected sessions are already linked to this task.</p>
      </Show>
      <Show when={error()}><p class="focus-alert" role="alert">{error()}</p></Show>
      <div class="focus-dialog-footer">
        <button type="button" class="button secondary" onClick={() => closeDialog("focus-link-session-dialog")}>Cancel</button>
        <button class="button primary" disabled={!selected() || busy()}>Link session</button>
      </div>
    </form>
  </Modal>;
}
