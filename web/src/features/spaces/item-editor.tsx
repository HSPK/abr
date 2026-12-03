import { For, Show, batch, createMemo, createSignal, createUniqueId, onCleanup } from "solid-js";
import type { SpaceDoc, SpaceNode, SpaceOp } from "../../../../src/protocol/space-protocol.ts";
import { SearchSelectControl } from "../../components/select-control.tsx";
import { Icon } from "../../components/index.ts";
import { InlineForm } from "./forms.tsx";
import { movingIds, safeReference } from "./geometry.ts";
import { exactSession, workStatuses, type Commit, type LiveSession } from "./types.ts";
import "./item-editor.css";

type Patch = Extract<SpaceOp, { type: "update" }>["patch"];
const fields = ["title", "body", "frameId", "x", "y", "width", "height", "status", "owner", "next", "url"] as const;
const reviewFields = [...fields, "decisionOptions", "decisionAnswer", "sessionId", "generation", "collapsed"] as const;
const optionText = (node: SpaceNode) => node.decisionOptions?.join("\n") ?? "";

export function ItemEditor(props: {
  initial: SpaceNode; revision: number; doc: SpaceDoc; sessions: readonly LiveSession[];
  busy: boolean; error: string; refresh(): Promise<boolean>; save: Commit; done(id: string): void; close(): void;
}) {
  const id = props.initial.id;
  const [base, setBase] = createSignal({ node: props.initial, revision: props.revision });
  const [draft, setDraft] = createSignal(props.initial);
  const [options, setOptions] = createSignal(optionText(props.initial));
  const [validation, setValidation] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const fieldId = createUniqueId();
  let reviewNotice: HTMLDivElement | undefined, alive = true;
  onCleanup(() => { alive = false; });
  const latest = createMemo(() => props.doc.nodes.find(n => n.id === id));
  const stale = () => props.doc.revision !== base().revision;
  const choiceEdit = () => options() !== optionText(base().node);
  const candidateFrames = createMemo(() => {
    const family = movingIds(props.doc.nodes, [id]);
    return props.doc.nodes.filter(n => n.kind === "frame" && !family.has(n.id));
  });
  function change<K extends (typeof fields)[number]>(key: K, value: SpaceNode[K]) {
    setDraft(n => ({ ...n, [key]: value })); setValidation("");
  }
  function changes(value: SpaceNode) {
    return Object.fromEntries(fields.filter(k => base().node[k] !== value[k]).map(k => [k, value[k]]));
  }
  function review() {
    const current = latest();
    if (!current) return;
    const merged = { ...current, ...changes(draft()) };
    batch(() => {
      if (!choiceEdit()) setOptions(optionText(current));
      setBase({ node: current, revision: props.doc.revision }); setDraft(merged); setValidation("");
    });
  }
  async function submit(e: Event) {
    e.preventDefault();
    const current = latest();
    if (!current || stale() || saving() || props.busy) return;
    setValidation("");
    const value = { ...draft(), title: draft().title.trim() };
    if (!value.title) { setValidation("Enter a title."); return; }
    if (value.kind === "reference" && value.url && !safeReference(value.url)) {
      setValidation("Use an http or https address without credentials."); return;
    }
    const patch: Patch = Object.fromEntries(Object.entries(changes(value)).map(([k, v]) => [k, v ?? null]));
    if (choiceEdit()) {
      const choices = options().split("\n").map(v => v.trim()).filter(Boolean);
      if (choices.length && (choices.length < 2 || choices.length > 8 || choices.some(v => v.length > 256) || new Set(choices).size !== choices.length)) {
        setValidation("Use 2–8 different options (up to 256 characters each), or leave blank for a written answer."); return;
      }
      patch.decisionOptions = choices.length ? choices : null;
    }
    if (choiceEdit() || patch.status === "decision") patch.decisionAnswer = null;
    const ops: SpaceOp[] = Object.keys(patch).length ? [{ type: "update", id, patch }] : [];
    if (value.kind === "frame" && (patch.x !== undefined || patch.y !== undefined)) {
      const dx = (patch.x ?? current.x) - current.x, dy = (patch.y ?? current.y) - current.y;
      const ids = movingIds(props.doc.nodes, [id]); ids.delete(id);
      ops.push(...props.doc.nodes.filter(n => ids.has(n.id)).map(n =>
        ({ type: "update" as const, id: n.id, patch: { x: n.x + dx, y: n.y + dy } })));
    }
    setSaving(true);
    try {
      const saved = await props.save(ops, base().revision);
      if (alive && saved) props.done(id);
      else if (alive && !props.error) setValidation("Could not save this item. Your edits are still here.");
    } catch (e) { if (alive) setValidation(e instanceof Error ? e.message : "Could not save this item."); }
    finally { if (alive) setSaving(false); }
  }
  return <InlineForm title="Item details" class="space-item-editor" busy={saving() || props.busy} close={props.close}>
    <form class="space-form" onSubmit={e => void submit(e)}>
      <div class="space-editor-scroll"><fieldset class="space-editor-fields" aria-label="Item fields" disabled={saving()}>
        <label>Title<input autofocus required maxLength={256} value={draft().title} onInput={e => change("title", e.currentTarget.value)} /></label>
        <label>Body<textarea rows={3} maxLength={16384} value={draft().body} placeholder="Details, context, or a question…"
          onInput={e => change("body", e.currentTarget.value)} /></label>
        <Show when={draft().kind === "work"}>
          <fieldset class="space-status-choices"><legend>Status</legend><For each={workStatuses}>{s =>
            <label><input type="radio" name={`${fieldId}-status`} checked={(draft().status ?? "todo") === s.value}
              onChange={() => change("status", s.value)} />{s.label}</label>
          }</For></fieldset>
          <label>Owner<input value={draft().owner ?? ""} maxLength={512} onInput={e => change("owner", e.currentTarget.value || undefined)} /></label>
          <label>Next step<input value={draft().next ?? ""} maxLength={2048} onInput={e => change("next", e.currentTarget.value || undefined)} /></label>
          <Show when={draft().status === "decision" || choiceEdit()}><label>Decision options<textarea rows={2} placeholder="One option per line (optional)"
            value={options()} onInput={e => { setOptions(e.currentTarget.value); setValidation(""); }} /></label></Show>
          <Show when={draft().decisionAnswer}><p class="space-muted">Recorded decision: {draft().decisionAnswer}</p></Show>
        </Show>
        <Show when={draft().kind === "reference"}><label>URL<input type="url" maxLength={2048} placeholder="https://"
          value={draft().url ?? ""} onInput={e => change("url", e.currentTarget.value || undefined)} /></label></Show>
        <Show when={draft().kind === "session"}><details><summary>Pinned session</summary>
          <p class="space-muted">{exactSession(draft(), props.sessions)?.title ?? "Bound generation unavailable"}<br/>
            Session: {draft().sessionId}<br/>Generation: {draft().generation}</p>
        </details></Show>
        <Show when={candidateFrames().length}>
          <div><label for={`${fieldId}-frame`}>Frame</label><SearchSelectControl inline id={`${fieldId}-frame`} label="Frame" value={draft().frameId ?? ""}
            options={[{ value: "", label: "Outside frames" }, ...candidateFrames().map(n => ({ value: n.id, label: n.title }))]}
            disabled={saving()} onChange={v => change("frameId", v || undefined)} /></div>
        </Show>
        <details><summary>Position &amp; size</summary><div class="space-two">
          <For each={["x", "y", "width", "height"] as const}>{k => <label>{k.toUpperCase()}<input type="number" step="any"
            min={k === "x" || k === "y" ? -1000000 : 1} max={k === "x" || k === "y" ? 1000000 : 32768}
            required value={draft()[k]} onInput={e => change(k, e.currentTarget.valueAsNumber)} /></label>}</For>
        </div></details>
        <Show when={stale() && latest()}>{n => <div class="space-warning" ref={reviewNotice} tabIndex={-1}>
          <b>Space changed · revision {props.doc.revision}</b>
          <p>Your draft is intact. Review the latest values before saving your changed fields.</p>
          <dl><For each={reviewFields.filter(k => JSON.stringify(base().node[k]) !== JSON.stringify(n()[k]))}>{k =>
            <><dt>{k}</dt><dd>{String(n()[k] ?? "Not set")}</dd></>}</For></dl>
          <button type="button" class="button" disabled={props.busy} onClick={review}><Icon name="check" />Keep my edits</button>
        </div>}</Show>
      </fieldset></div>
      <Show when={!latest() || props.error || validation()}><div role="alert" class="space-warning">
        {!latest() ? "This item was removed. Copy your edits before closing." : validation() || props.error}
        <Show when={props.error}><button type="button" class="button" disabled={saving() || props.busy} onClick={() => void props.refresh()}><Icon name="refresh" />Refresh space</button></Show>
      </div></Show>
      <footer><Show when={stale() && latest()}><button type="button" class="button" onClick={() => reviewNotice?.focus()}><Icon name="info" />Review changes</button></Show>
        <button type="button" class="button" disabled={saving() || props.busy} onClick={props.close}><Icon name="close" />Cancel</button>
        <button type="submit" class="button space-primary" disabled={saving() || props.busy || stale() || !latest()}><Icon name="check" />Save item</button></footer>
    </form>
  </InlineForm>;
}
