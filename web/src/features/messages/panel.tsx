import { For, Show } from "solid-js";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view, closeDialog } from "../../app/state.ts";
import { Button, Icon, Modal } from "../../components/index.tsx";
import type { MessageControls } from "./controller.ts";
import "./style.css";

export function MessageControlsButton(props: { actions: () => ApplicationActions }) {
  return <Show when={view.selected}>
    <Button class="button icon-button" aria-label="Manage queued messages" title="Manage queued messages"
      onClick={() => props.actions().messageControls.openQueue()}><Icon name="clock" /></Button>
  </Show>;
}
export function MessageControlsDialog(props: { actions: () => ApplicationActions }) {
  return <Show when={view.dialogs["message-controls-dialog"]}>
    <Dialog controller={props.actions().messageControls} />
  </Show>;
}
function Dialog(props: { controller: MessageControls }) {
  const state = props.controller.view;
  const rewind = () => state.mode.startsWith("rewind");
  return <Modal id="message-controls-dialog" class="confirmation-dialog" title="Message controls" initialFocus="message-controls-cancel">
    <div class="message-controls-body">
    <Show when={state.mode === "queue"} fallback={<>
      <p>{rewind() ? "Remove this message and every later turn from Copilot's conversation. Project files will not be rolled back."
        : state.mode === "edit" ? "Update this queued message without changing its delivery position." : "Remove this message only if it is still queued."}</p>
      <Show when={state.mode === "edit" || state.mode === "rewind-edit"} fallback={<p class="field-help">{state.text.slice(0, 400)}</p>}>
        <label for="message-edit-text">Message</label>
        <textarea id="message-edit-text" value={state.text} maxLength={65536}
          disabled={state.busy || state.unknown || Boolean(state.outcome)} onInput={event => props.controller.setText(event.currentTarget.value)} />
      </Show>
      <Show when={state.mode === "rewind-edit"}><p class="field-help">The edited text returns to your draft. Send it yourself when ready; nothing is sent automatically.</p></Show>
    </>}>
      <p class="field-help">Only native queued messages can be edited or withdrawn here. Already processed messages use the message menu.</p>
      <Button class="button" disabled={state.loading || state.busy} onClick={() => void props.controller.refresh()}>Refresh queue</Button>
      <Show when={!state.loading && !state.rows.length && !state.error}><p>No queued messages.</p></Show>
      <For each={state.rows}>{row => <article class="message-control-row">
        <p class="message-control-preview">{row.text}</p>
        <Button class="button" disabled={!state.supported || !row.editable || state.busy || state.unknown}
          onClick={() => props.controller.choose(row, true)}>Edit queued message</Button>
        <Button class="button" disabled={!state.supported || state.busy || state.unknown}
          onClick={() => props.controller.choose(row, false)}>Withdraw queued message</Button>
        <Show when={!row.editable}><p class="field-help">This preview is shortened or redacted; editing is unavailable.</p></Show>
      </article>}</For>
      <Show when={state.truncated}><p class="field-help">Showing a bounded queue preview. Refresh after processing these messages.</p></Show>
    </Show>
    <Show when={state.loading}><p role="status">Reading native message state…</p></Show>
    <Show when={state.error}><p class="notice danger" role="alert">{state.error}</p></Show>
    <Show when={state.outcome}><p role="status">{state.outcome}</p></Show>
    <div class="dialog-actions">
      <Button id="message-controls-cancel" class="button" onClick={() => closeDialog("message-controls-dialog")}>Close</Button>
      <Show when={state.unknown}><Button class="button" disabled={state.busy} onClick={() => void props.controller.checkOutcome()}>Check receipt</Button></Show>
      <Show when={state.mode !== "queue" && !state.outcome}><Button class="button primary"
        disabled={!state.supported || state.loading || state.busy || state.unknown || state.mode.includes("edit") && !state.text.trim()}
        onClick={() => void props.controller.confirm()}>{state.mode === "edit" ? "Save edit" : state.mode === "rewind-edit" ? "Rewind and restore draft" : "Confirm withdrawal"}</Button></Show>
    </div>
    </div>
  </Modal>;
}
