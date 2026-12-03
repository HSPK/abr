import { For, Show, createEffect, createMemo, createSignal, createUniqueId, onMount, type JSX } from "solid-js";
import type { SpaceNode } from "../../../../src/protocol/space-protocol.ts";
import { Icon } from "../../components/index.ts";
import { SearchSelectControl } from "../../components/select-control.tsx";
import { projectChoices } from "../../domain/project-groups.ts";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { kindIcon, type LiveSession } from "./types.ts";
import { canReceiveContext, pickerOptions, sessionToken } from "./session.ts";
import "./session-picker.css";

export function InlineForm(props: { title: string; class?: string; busy?: boolean; close(): void; children: JSX.Element }) {
  let region!: HTMLElement;
  const id = createUniqueId();
  onMount(() => queueMicrotask(() => {
    if (region.isConnected) (region.querySelector<HTMLElement>("input:not(:disabled), textarea:not(:disabled)") ?? region).focus({ preventScroll: true });
  }));
  return <section ref={region} class={`space-inline-form ${props.class ?? ""}`} aria-labelledby={id} tabIndex={-1}
    onKeyDown={e => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && !props.busy &&
          !region.querySelector('[aria-expanded="true"][aria-haspopup="listbox"],[role="combobox"][aria-expanded="true"]')) {
        e.preventDefault(); e.stopPropagation(); props.close();
      }
    }}>
    <header><h2 id={id}>{props.title}</h2></header>
    {props.children}
  </section>;
}
export function SessionPicker(props: {
  label: string; value: string; sessions: readonly LiveSession[]; handoff?: boolean; disabled?: boolean; change(value: string): void;
}) {
  const id = createUniqueId(), [project, setProject] = createSignal("");
  const projects = createMemo(() => [{ value: "", label: "All projects", detail: "" }, ...projectChoices(props.sessions)]);
  const scoped = createMemo(() => props.sessions.filter(s => !project() || projectKey(s.machineId, s.cwd) === project()));
  const options = createMemo(() => pickerOptions(scoped(), Boolean(props.handoff)));
  const selection = createMemo(() => options().find(o => o.value === props.value && !o.disabled));
  const clear = () => { if (props.value) props.change(""); };
  createEffect(() => { if (props.value && !selection()) clear(); });
  const hint = createMemo(() => {
    if (!props.sessions.length) return "No sessions are registered. Start a Copilot session with the abr extension.";
    if (!scoped().length) return "No sessions remain in this project. Choose another project.";
    if (!props.handoff) return "Choose a session to pin. Offline sessions can be pinned too.";
    if (scoped().some(canReceiveContext)) return "Choose an online session with Space tools to receive the selection.";
    const offline = scoped().some(s => !s.connected || !s.machineConnected);
    const unsupported = scoped().some(s => s.connected && s.machineConnected && !s.spaceTools);
    return [project() ? "No handoff targets in this project." : "No handoff targets.",
      offline && "Reconnect an offline session or machine.",
      unsupported && "Load the updated abr extension in a Copilot session to enable Space tools."].filter(Boolean).join(" ");
  });
  return <div class="space-session-picker">
    <div><label for={`${id}-project`}>Project</label>
      <SearchSelectControl inline id={`${id}-project`} label="Project" value={project()} placeholder="Find a project by name or path…"
        disabled={props.disabled} options={projects()} onSearchStart={clear} onChange={v => { clear(); setProject(v); }} />
      <Show when={projects().find(p => p.value === project())?.detail}>{detail => <small class="space-picker-detail">{detail()}</small>}</Show>
    </div>
    <div><label for={`${id}-session`}>{props.label}</label>
      <SearchSelectControl inline id={`${id}-session`} label={props.label} value={props.value || undefined} options={options()}
        placeholder="Search sessions…" disabled={props.disabled} onSearchStart={clear} onChange={props.change} /></div>
    <p class="space-picker-detail" role="status"><Show when={selection()} fallback={hint()}>{o => `Destination: ${o().detail}`}</Show></p>
  </div>;
}
export function Handoff(props: {
  selected: SpaceNode[]; sessions: readonly LiveSession[]; disabled: boolean; send(s: LiveSession): Promise<void>; close(): void; error: string;
}) {
  const [choice, setChoice] = createSignal("");
  const target = createMemo(() => choice() && props.sessions.find(s => sessionToken(s) === choice() && canReceiveContext(s)));
  return <div class="space-form">
    <p>Share these items with one exact session. Its agent can read this selection, update its content, and add related items. Nothing is sent until you confirm.</p>
    <ul class="space-preview-list"><For each={props.selected}>{n => <li><Icon name={kindIcon[n.kind]} />
      <span><b>{n.title}</b><Show when={n.body}><small>{n.body.slice(0, 180)}{n.body.length > 180 ? "…" : ""}</small></Show></span></li>}</For></ul>
    <SessionPicker label="Target session" sessions={props.sessions} handoff value={choice()} disabled={props.disabled} change={setChoice} />
    <Show when={props.error}><p class="space-warning" role="alert">{props.error}</p></Show>
    <footer><button type="button" class="button" onClick={props.close}><Icon name="close" />Cancel</button>
      <button type="button" class="button space-primary" disabled={props.disabled || !target()} onClick={() => {
        const s = target();
        if (s && !props.disabled) void props.send(s);
      }}><Icon name="arrow" />Send context</button></footer>
  </div>;
}

export function PinForm(props: {
  sessions: readonly LiveSession[]; busy: boolean; stale: boolean; error: string; close(): void; pin(s: LiveSession): void;
}) {
  const [choice, setChoice] = createSignal("");
  const selected = () => props.sessions.find(s => sessionToken(s) === choice());
  return <InlineForm title="Pin session" busy={props.busy} close={props.close}>
    <div class="space-form">
      <SessionPicker label="Source session" value={choice()} sessions={props.sessions}
        disabled={props.busy || props.stale} change={setChoice} />
      <Show when={props.stale || props.error}><p role="alert" class="space-warning">{props.error || "Space changed. Cancel and choose the session again."}</p></Show>
      <footer><button type="button" class="button" disabled={props.busy} onClick={props.close}><Icon name="close" />Cancel</button>
        <button type="button" class="button space-primary" disabled={props.busy || props.stale || !selected()}
          onClick={() => { const s = selected(); if (s && !props.busy && !props.stale) props.pin(s); }}><Icon name="pin" />Pin session</button></footer>
    </div>
  </InlineForm>;
}
