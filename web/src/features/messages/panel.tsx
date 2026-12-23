import { Show, createEffect, onMount } from "solid-js";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import type { MessageControls } from "./controller.ts";
import "./style.css";

export function MessageRecovery(props: { actions: () => ApplicationActions }) {
  const controller = () => props.actions().messageControls;
  const state = () => controller().view;
  return <Show when={view.signedIn && state().recovery}>
    <section class="message-recovery" aria-label="Message update">
      <p class="field-help">{state().sessionTitle}</p>
      <p class="notice danger" role="alert">{state().error}</p>
      <Show when={state().mode === "rewind-edit"}>
        <textarea aria-label="Edited message" value={state().text} readOnly />
      </Show>
      <div class="message-recovery-actions">
        <Show when={state().unknown} fallback={
          <Button class="button compact" disabled={state().busy} onClick={() => controller().cancelHistory()}>Dismiss</Button>
        }><Button class="button compact" disabled={state().busy} onClick={() => void controller().checkOutcome()}>Check receipt</Button></Show>
      </div>
    </section>
  </Show>;
}

type InlineProps = { controller: MessageControls; formId: string };

function cancelOnEscape(event: KeyboardEvent, controller: MessageControls) {
  if (event.key !== "Escape" || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  controller.cancelHistory();
}

export function InlineMessageActions(props: InlineProps) {
  const state = props.controller.view;
  const edit = () => state.mode === "rewind-edit";
  let form!: HTMLFormElement;
  let cancel: HTMLButtonElement | undefined;
  onMount(() => {
    if (!edit()) cancel?.focus({ preventScroll: true });
    form.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  return <form ref={form} id={props.formId} class="inline-message-actions" aria-busy={state.busy}
    aria-label={edit() ? "Edit sent message" : "Rewind message"}
    onSubmit={event => { event.preventDefault(); void props.controller.confirm(); }}
    onKeyDown={event => cancelOnEscape(event, props.controller)}>
    <Button ref={cancel} type="button" class="button icon-button" disabled={state.busy || state.unknown}
      aria-label={edit() ? "Cancel edit" : "Cancel rewind"} onClick={() => props.controller.cancelHistory()}><Icon name="close" /></Button>
    <Show when={state.unknown} fallback={
      <Button type="submit" class={edit() ? "button primary compact" : "button destructive compact"}
        aria-label={edit() ? "Save and send" : "Rewind conversation"}
        disabled={state.busy || edit() && !state.text.trim()}>
        {edit() ? "Save and send" : "Rewind"}
      </Button>
    }><Button type="button" class="button compact" disabled={state.busy} onClick={() => void props.controller.checkOutcome()}>Check receipt</Button></Show>
  </form>;
}

export function InlineMessageEditor(props: InlineProps) {
  const state = props.controller.view;
  let textarea!: HTMLTextAreaElement;
  if (!CSS.supports("field-sizing", "content")) {
    createEffect(() => {
      state.text;
      textarea.style.height = "auto";
      textarea.style.height = `${textarea.scrollHeight}px`;
    });
  }
  onMount(() => textarea.focus({ preventScroll: true }));
  return <textarea ref={textarea} form={props.formId} class="event-content inline-message-editor" rows={1} autocomplete="off"
    aria-label="Edit message" value={state.text} maxLength={65536} readOnly={state.busy || state.unknown}
    onKeyDown={event => cancelOnEscape(event, props.controller)} onInput={event => props.controller.setText(event.currentTarget.value)} />;
}
