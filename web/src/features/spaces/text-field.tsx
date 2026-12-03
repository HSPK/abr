import { Show, createSignal, createUniqueId } from "solid-js";
import type { SpaceNode } from "../../../../src/protocol/space-protocol.ts";
import type { Commit } from "./types.ts";
import { safeReference } from "./geometry.ts";

type Field = "body" | "owner" | "next" | "url" | "decisionOptions";
const limits = { body: 16384, owner: 512, next: 2048, url: 2048, decisionOptions: 8 * 257 };
export function CardTextField(props: { node: SpaceNode; field: Field; label: string; placeholder?: string; busy: boolean; revision: number; commit: Commit }) {
  const [draft, setDraft] = createSignal<{ original: string; text: string }>();
  const [saving, setSaving] = createSignal(false), [error, setError] = createSignal("");
  const errorId = createUniqueId();
  const current = () => props.field === "decisionOptions" ? props.node.decisionOptions?.join("\n") ?? "" : props.node[props.field] ?? "";
  const multiline = () => props.field === "body" || props.field === "decisionOptions";
  const value = () => draft()?.text ?? current();
  function reset() { setDraft(undefined); setError(""); }
  async function save() {
    const d = draft();
    if (!d || saving()) return;
    if (current() === d.text) { reset(); return; }
    if (current() !== d.original) { setError("Changed elsewhere. Copy your edits or press Escape to use the latest text."); return; }
    if (props.field === "url" && d.text && !safeReference(d.text)) { setError("Use an http or https address without credentials."); return; }
    const options = props.field === "decisionOptions" ? d.text.split("\n").map(v => v.trim()).filter(Boolean) : undefined;
    if (options?.length && (options.length < 2 || options.length > 8 || options.some(v => v.length > 256) || new Set(options).size !== options.length)) {
      setError("Use 2–8 different options (up to 256 characters each), or leave blank for a written answer."); return;
    }
    setSaving(true);
    try {
      const patch = options ? { decisionOptions: options.length ? options : null }
        : props.field === "body" ? { body: d.text } : { [props.field]: d.text || null };
      if (await props.commit([{ type: "update", id: props.node.id, patch }], props.revision)) reset();
      else setError("Not saved. Your text is still here. Press Ctrl+Enter to retry.");
    } finally { setSaving(false); }
  }
  const control = {
    get "aria-label"() { return props.label; }, get placeholder() { return props.placeholder ?? props.label; },
    get maxLength() { return limits[props.field]; }, get readOnly() { return saving() || props.busy; },
    get "aria-invalid"() { return Boolean(error()); }, get "aria-describedby"() { return error() ? errorId : undefined; },
    get value() { return value(); },
    onInput(e: InputEvent & { currentTarget: HTMLInputElement | HTMLTextAreaElement }) {
      setDraft({ original: draft()?.original ?? current(), text: e.currentTarget.value }); setError("");
    },
    onBlur() { void save(); },
    onKeyDown(e: KeyboardEvent) {
      if (e.isComposing || e.keyCode === 229 || saving()) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); reset(); }
      else if (e.key === "Enter" && (!multiline() || e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); }
    },
  };
  return <>
    <Show when={multiline()} fallback={<input class="space-text-field" type={props.field === "url" ? "url" : "text"} {...control} />}>
      <textarea class={props.field === "body" ? "space-node-body space-body-field" : "space-text-field"} rows={1} {...control} />
    </Show>
    <Show when={error()}><small class="space-title-error" role="alert" id={errorId}>{error()}</small></Show>
  </>;
}
