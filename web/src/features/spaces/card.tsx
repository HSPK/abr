import { For, Show, createEffect, createMemo, createSignal, createUniqueId, on } from "solid-js";
import type { ApplicationActions } from "../../app/contracts.ts";
import type { SpaceNode } from "../../../../src/protocol/space-protocol.ts";
import { Icon } from "../../components/index.ts";
import { sessionIndicator } from "../../domain/model.ts";
import { SessionConversation } from "../timeline/panel.tsx";
import { safeReference, type Rect } from "./geometry.ts";
import { kindLabel, kindIcon, workStatuses, type Commit, type LiveSession } from "./types.ts";
import { SpaceDecision } from "./decision.tsx";
import { CardTextField } from "./text-field.tsx";
import { CardTitle } from "./card-title.tsx";

export function SpaceCard(props: {
  node: SpaceNode; rect: Rect; selected: boolean; moving: boolean; folded: boolean; focused: boolean; live?: LiveSession;
  actions: () => ApplicationActions; conversation: boolean; memberCount: number; busy: boolean; revision: number; commit: Commit;
  select(add: boolean): void; settings(): void; answer(): void; fold(): void; enterFrame(): void;
  renaming: boolean; beginRename(): void; rename(title: string): Promise<boolean>; endRename(): void;
}) {
  let pick: HTMLButtonElement | undefined;
  const statusId = createUniqueId();
  const n = () => props.node, live = () => props.live;
  const field = (name: "body" | "owner" | "next" | "url" | "decisionOptions", label: string, placeholder = label) =>
    <CardTextField node={n()} busy={props.busy} revision={props.revision} commit={props.commit} field={name} label={label} placeholder={placeholder} />;
  const indicator = createMemo(() => { const s = live(); return s && sessionIndicator(s); });
  const stateLabel = () => indicator()?.label ?? "Bound generation unavailable";
  const [focusWithin, setFocusWithin] = createSignal(false);
  createEffect(on(() => focusWithin() && live()?.statusTone === "unread", unread => {
    const session = live();
    if (unread && session && document.hasFocus() && !document.hidden) props.actions().markSessionRead(session, true);
  }));
  const foldLabel = () => props.folded ? "Expand conversation" : "Collapse conversation";
  const binding = createMemo(() => {
    const s = live();
    return !props.folded && props.conversation && s ? JSON.stringify([s.id, s.generation]) : "";
  });
  const KindLine = () => <span class="space-kind-line"><Icon name={kindIcon[n().kind]} />{kindLabel[n().kind]}
    <Show when={n().kind === "frame"}><span class="space-count">{props.memberCount} items</span></Show>
  </span>;
  const StatusDot = () => <span class="session-indicator" data-state={indicator()?.state ?? "offline"} title={stateLabel()}>
    <span id={statusId} class="visually-hidden">{stateLabel()}</span>
  </span>;
  return <article class="space-node" aria-label={`${kindLabel[n().kind]}: ${n().title}`} data-space-node={n().id}
    data-kind={n().kind} data-selected={props.selected} data-moving={props.moving} data-folded={props.folded}
    onFocusIn={() => setFocusWithin(true)} onFocusOut={e => {
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setFocusWithin(false);
    }}
    style={{ transform: `translate(${props.rect.x}px, ${props.rect.y}px)`, width: `${props.rect.width}px`, height: `${props.rect.height}px` }}
    onClick={e => { if (e.currentTarget.contains(e.target) && !(e.target as Element).closest("a,button,input,textarea,.space-decision,.session-conversation")) props.select(e.shiftKey || e.ctrlKey || e.metaKey); }}>
    <header class="space-node-head" data-space-handle="">
      <div class="space-node-heading">
        <button ref={pick} type="button" class="space-node-pick" data-space-handle="" aria-label={`Select ${n().title}`}
          aria-describedby={n().kind === "session" ? statusId : undefined}
          aria-pressed={props.selected} aria-keyshortcuts="F2 Shift+F10" onClick={e => props.select(e.shiftKey || e.ctrlKey || e.metaKey)}
          onDblClick={e => { e.stopPropagation(); if (!props.busy) props.beginRename(); }}>
          <Show when={n().kind === "session"} fallback={<KindLine />}><StatusDot /></Show>
        </button>
        <CardTitle title={n().title} editing={props.renaming} busy={props.busy} begin={props.beginRename}
          rename={props.rename} end={props.endRename} focusHandle={() => pick?.focus({ preventScroll: true })} />
      </div>
      <Show when={n().kind === "session"}>
        <Show when={live()?.machineName}>{name => <span class="space-session-machine" title={name()}><Icon name="machines" /><span>{name()}</span></span>}</Show>
        <div class="space-node-actions space-session-controls">
          <button type="button" class="space-icon" disabled={!live() || props.busy} aria-expanded={!props.folded}
            aria-label={foldLabel()} title={foldLabel()} onClick={props.fold}><Icon name="chevron" /></button>
          <button type="button" class="space-icon" disabled={!live()} aria-label="Open session" title="Open session" onClick={() => {
            const s = live();
            if (s && props.actions().panels.session(s.id)?.generation === n().generation) props.actions().selectSession(s.id);
          }}><Icon name="open-session" /></button>
        </div>
      </Show>
      <Show when={n().kind === "work"}>
        <div class="space-node-actions space-quick-status" role="group" aria-label={`Status of ${n().title}`}>
          <For each={workStatuses}>{s => <button type="button" aria-label={s.label} title={s.label} aria-pressed={(n().status ?? "todo") === s.value}
            aria-disabled={props.busy || s.value === "decision" && Boolean(n().decisionAnswer)} onClick={() => {
              if (!props.busy && (n().status ?? "todo") !== s.value && !(s.value === "decision" && n().decisionAnswer))
                void props.commit([{ type: "update", id: n().id, patch: { status: s.value } }], props.revision);
            }}><Icon name={s.icon} /></button>}</For>
        </div>
      </Show>
      <Show when={n().kind === "frame"}>
        <div class="space-node-actions">
          <button type="button" title="Focus frame" aria-label={`Focus frame ${n().title}`} onClick={props.enterFrame}><Icon name="grid" /></button>
          <button type="button" disabled={props.busy || props.focused} onClick={props.fold}
            aria-label={props.folded ? "Unfold frame" : "Fold frame"} aria-expanded={!props.folded}><Icon name="chevron" /></button>
        </div>
      </Show>
      <button type="button" class="space-icon space-settings-button" aria-label="Item settings" title="Item settings"
        aria-disabled={props.busy} onClick={() => { if (!props.busy) props.settings(); }}><Icon name="settings" /></button>
    </header>
    <Show when={n().kind !== "session" && !props.folded}>
      <CardTextField node={n()} busy={props.busy} revision={props.revision} commit={props.commit} field="body"
        label={n().kind === "note" ? "Note text" : "Body"} placeholder={n().kind === "note" ? "Write a note…" : "Details…"} />
      <Show when={n().kind === "reference"}><div class="space-ref">{field("url", "URL", "https://")}
        <Show when={safeReference(n().url)}>{url =>
          <a href={url()} target="_blank" rel="noopener noreferrer" aria-label="Open reference" title="Open reference"><Icon name="open-session" /></a>
        }</Show>
      </div></Show>
      <Show when={n().kind === "work"}>
        <footer class="space-work-meta">
          <label><Icon name="arrow" />{field("next", "Next step")}</label>
          <label><Icon name="user" />{field("owner", "Owner")}</label>
          <Show when={n().status === "decision" && !n().decisionAnswer}>{field("decisionOptions", "Decision options", "Options (one per line)")}</Show>
        </footer>
      </Show>
      <Show when={n().kind === "work" && (n().status === "decision" || n().decisionAnswer)}>
        <SpaceDecision node={n()} busy={props.busy} answer={props.answer} />
      </Show>
    </Show>
    <Show when={n().kind === "session" && binding()} keyed>{_binding => {
      const sessionId = n().sessionId!, generation = n().generation!;
      return <SessionConversation sessionId={sessionId} generation={generation} title={n().title}
        active={true} services={props.actions().panels} />;
    }}</Show>
  </article>;
}
