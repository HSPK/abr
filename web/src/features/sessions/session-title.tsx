import { createSignal } from "solid-js";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view } from "../../app/state.ts";
import "./session-title.css";

export function SessionTitle(props: { id: string; actions: () => ApplicationActions }) {
  const [draft, setDraft] = createSignal<string>();
  const [saving, setSaving] = createSignal(false);
  const title = () => draft() ?? view.target.title ?? "";
  let save: ReturnType<ApplicationActions["beginTitleEdit"]>;
  let original = "";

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
    <input aria-label="Session name" value={title()} maxLength={128} autocomplete="off" spellcheck={false}
      disabled={saving()} aria-busy={saving()} enterkeyhint="done"
      onFocus={event => {
        save = props.actions().beginTitleEdit(props.id);
        if (!save) { event.currentTarget.blur(); return; }
        original = title();
        setDraft(original);
      }}
      onInput={event => setDraft(event.currentTarget.value)}
      onBlur={() => void commit()}
      onKeyDown={event => {
        if (event.isComposing || event.keyCode === 229 || !["Enter", "Escape"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") save = undefined;
        event.currentTarget.blur();
      }} />
  </span>;
}
