import { createSignal, onCleanup } from "solid-js";
import type { ApplicationActions } from "../../app/contracts.ts";
import { notice, view } from "../../app/state.ts";
import { inlineEditKey } from "../../shared/inline-edit.ts";
import "./session-title.css";

export function SessionTitle(props: { id: string; actions: () => ApplicationActions }) {
  const [draft, setDraft] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);
  const title = () => draft() ?? view.target.title ?? "";
  let save: ReturnType<ApplicationActions["beginTitleEdit"]>;
  let original = "";
  onCleanup(() => notice("session-title-error"));

  async function commit() {
    const submit = save;
    save = undefined;
    const name = title().trim();
    if (!submit || name === original.trim()) { setDraft(undefined); return; }
    setSaving(true);
    try { await submit(name); }
    finally { setDraft(undefined); setSaving(false); }
  }

  return <span class="session-title">
    <span class="session-title-size" aria-hidden="true">{view.target.title}</span>
    <input aria-label="Session name" aria-describedby="session-title-error" value={title()} maxLength={128} autocomplete="off" spellcheck={false}
      disabled={saving()} aria-busy={saving()} enterkeyhint="done"
      onFocus={event => {
        notice("session-title-error");
        save = props.actions().beginTitleEdit(props.id);
        if (!save) { event.currentTarget.blur(); return; }
        original = title();
        setDraft(original);
      }}
      onInput={event => setDraft(event.currentTarget.value)}
      onBlur={() => void commit()}
      onKeyDown={event => inlineEditKey(event, () => { save = undefined; })} />
  </span>;
}
