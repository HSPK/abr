import { Show, createEffect, onCleanup, onMount } from "solid-js";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view } from "../../app/state.ts";
import { Button } from "../../components/index.tsx";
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
      <div class="inline-message-actions">
        <Show when={state().unknown} fallback={
          <Button class="button compact" disabled={state().busy} onClick={() => controller().cancelHistory()}>Dismiss</Button>
        }><Button class="button compact" disabled={state().busy} onClick={() => void controller().checkOutcome()}>Check receipt</Button></Show>
      </div>
    </section>
  </Show>;
}
export function InlineMessageEditor(props: { controller: MessageControls }) {
  const state = props.controller.view;
  const edit = () => state.mode === "rewind-edit";
  let textarea: HTMLTextAreaElement | undefined;
  let form: HTMLFormElement | undefined;
  let cancel: HTMLButtonElement | undefined;
  function resize() {
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(360, Math.max(80, textarea.scrollHeight))}px`;
  }
  onMount(() => {
    resize(); (edit() ? textarea : cancel)?.focus({ preventScroll: true });
    const frame = requestAnimationFrame(() => form?.closest(".event")?.scrollIntoView({ block: "nearest" }));
    onCleanup(() => cancelAnimationFrame(frame));
  });
  createEffect(() => { state.text; resize(); });
  return <form ref={form} class="inline-message-editor" aria-label={edit() ? "Edit sent message" : "Rewind message"}
    onSubmit={event => { event.preventDefault(); void props.controller.confirm(); }}
    onKeyDown={event => {
      if (event.key === "Escape" && !event.isComposing) { event.preventDefault(); event.stopPropagation(); props.controller.cancelHistory(); }
    }}>
    <Show when={edit()} fallback={<>
      <pre class="event-content">{state.text}</pre>
      <p class="field-help">Removes this message and all later turns from the conversation. Project files and your composer draft stay unchanged.</p>
    </>}>
      <textarea ref={textarea} aria-label="Edit message" value={state.text} maxLength={65536}
        readOnly={state.busy || state.unknown} onInput={event => props.controller.setText(event.currentTarget.value)} />
      <p class="field-help">Replaces this message and later turns. Project files and your composer draft stay unchanged.</p>
    </Show>
    <Show when={state.busy}><p role="status">{state.loading ? "Reading native message state…" : edit() ? "Saving edit…" : "Rewinding…"}</p></Show>
    <Show when={state.error}><p class="notice danger" role="alert">{state.error}</p></Show>
    <div class="inline-message-actions">
      <Button ref={cancel} type="button" class="button compact" disabled={state.busy || state.unknown}
        onClick={() => props.controller.cancelHistory()}>{edit() ? "Cancel edit" : "Cancel rewind"}</Button>
      <Show when={state.unknown} fallback={
        <Button type="submit" class={edit() ? "button primary compact" : "button destructive compact"} disabled={state.busy || edit() && !state.text.trim()}>
          {edit() ? "Save and send" : "Rewind conversation"}
        </Button>
      }><Button type="button" class="button compact" disabled={state.busy} onClick={() => void props.controller.checkOutcome()}>Check receipt</Button></Show>
    </div>
  </form>;
}
