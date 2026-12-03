import { Show, createEffect, createSignal, createUniqueId } from "solid-js";

export function CardTitle(props: {
  title: string; editing: boolean; busy: boolean;
  begin(): void; rename(title: string): Promise<boolean>; end(): void; focusHandle(): void;
}) {
  let input!: HTMLInputElement, original = "", composing = false, deferredBlur = false;
  const [draft, setDraft] = createSignal<string>();
  const [saving, setSaving] = createSignal(false), [error, setError] = createSignal("");
  const errorId = createUniqueId();
  createEffect(() => {
    if (!props.editing) { setDraft(undefined); setError(""); return; }
    if (draft() !== undefined) return;
    original = props.title;
    setDraft(original);
    // Creation and keyboard rename select the title. A click keeps the native caret.
    if (document.activeElement !== input) { input.focus({ preventScroll: true }); input.select(); }
  });
  function begin() { if (!props.busy && !props.editing) props.begin(); }
  function end(restore: boolean) {
    const focused = document.activeElement === input;
    props.end();
    if (restore && focused) props.focusHandle();
  }
  async function save(explicit: boolean) {
    if (!props.editing || saving() || (!explicit && error())) return;
    const title = input.value.trim();
    if (title === original) { end(explicit); return; }
    if (!title) { setError("Enter a title or press Escape."); return; }
    setSaving(true); setError("");
    try {
      if (await props.rename(title)) end(explicit);
      else setError("Title not saved. Your text is intact.");
    } finally { setSaving(false); }
  }
  return <div class="space-title-slot">
    <input ref={input} class="space-card-title" type="text" aria-label={props.editing ? "Item title" : `Rename ${props.title}`}
      value={draft() ?? props.title} maxLength={256} size={Math.max(1, props.title.length)} readOnly={!props.editing || saving()}
      aria-invalid={Boolean(error())} aria-describedby={error() ? errorId : undefined}
      onFocus={begin} onClick={begin} onInput={e => { setDraft(e.currentTarget.value); setError(""); }}
      onCompositionStart={() => { composing = true; }} onCompositionEnd={() => {
        composing = false;
        if (deferredBlur) { deferredBlur = false; queueMicrotask(() => { if (document.activeElement !== input) void save(false); }); }
      }}
      onBlur={() => { if (composing) deferredBlur = true; else void save(false); }}
      onKeyDown={e => {
        if (!props.editing || e.isComposing || e.keyCode === 229 || composing || (e.key !== "Escape" && e.key !== "Enter")) return;
        e.stopPropagation(); e.preventDefault();
        if (e.repeat || saving()) return;
        if (e.key === "Escape") end(true); else void save(true);
      }} />
    <Show when={error()}><span class="space-title-error" role="alert" id={errorId}>{error()}</span></Show>
  </div>;
}
