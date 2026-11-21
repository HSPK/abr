import { Show, createMemo, createSignal, createUniqueId, onCleanup, onMount } from "solid-js";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Button, Icon } from "../../components/index.tsx";
import { sessionIndicator } from "../../domain/model.ts";
import { PaneResize } from "../../shared/pane-resize.tsx";
import { boardState, type BoardSession } from "./model.ts";
import type { BoardCardPreferences } from "./preferences.ts";
import { SessionConversation, type PanelHistoryControls } from "../timeline/panel.tsx";
import { BoardPopover } from "./popover.tsx";

export function BoardPanel(props: {
  session: BoardSession; actions: () => ApplicationActions; active: boolean;
  card: BoardCardPreferences; collapsed: boolean; height: number; width: number; manual: boolean; first: boolean; last: boolean;
  change(patch: BoardCardPreferences): void;
  beginDrag(event: DragEvent): void; endDrag(): void; dragOver(event: DragEvent): void; drop(event: DragEvent): void;
  move(direction: -1 | 1): void;
}) {
  let panel!: HTMLElement;
  const previewId = createUniqueId();
  const panelId = createUniqueId();
  const [visible, setVisible] = createSignal(false);
  const [historyControls, setHistoryControls] = createSignal<PanelHistoryControls>();
  const [width, setWidth] = createSignal(props.card.width ?? props.width);
  const indicator = createMemo(() => sessionIndicator(props.session));
  const height = () => props.card.height ?? (props.card.expanded ? Math.max(360, props.height) : props.height);
  onMount(() => {
    const markRead = () => {
      const actions = props.actions(), target = actions.contextFor(panel);
      if (target.kind !== "session" || !target.unread || target.generation !== props.session.generation) return;
      // Let the clicked control finish before unread grouping can move this panel.
      queueMicrotask(() => {
        const current = actions.contextFor(panel);
        if (current.kind === "session" && current.generation === target.generation) actions.contextAction("mark-read", target);
      });
    };
    panel.addEventListener("click", markRead, true);
    const size = new ResizeObserver(() => setWidth(Math.round(panel.getBoundingClientRect().width)));
    size.observe(panel);
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)),
      { root: document.getElementById("boards-page") });
    observer.observe(panel);
    onCleanup(() => { panel.removeEventListener("click", markRead, true); observer.disconnect(); size.disconnect(); });
  });
  return <article ref={panel} id={panelId} class="board-panel" data-session-id={props.session.id} aria-label={props.session.title}
    style={{ "--card-width": `${props.card.width ?? props.width}px` }} data-sized={props.card.width !== undefined}
    data-state={boardState(props.session)} data-expanded={Boolean(props.card.expanded)} data-collapsed={props.collapsed}
    onDragOver={props.dragOver} onDrop={props.drop}>
    <header>
      <Show when={props.manual}>
        <button type="button" class="button icon-button board-drag-handle" aria-label="Reorder card" title="Drag or use Up/Down keys"
          draggable="true" onDragStart={props.beginDrag} onDragEnd={props.endDrag} onKeyDown={event => {
            if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault(); props.move(event.key === "ArrowUp" ? -1 : 1);
            }
          }}><Icon name="menu" /></button>
      </Show>
      <Button class="board-open" onClick={() => props.actions().selectSession(props.session.id)} title={props.session.title}>
        <span class="session-indicator" data-state={indicator().state} role="img" aria-label={indicator().label} /><span>{props.session.title}</span>
      </Button>
      <Button class="button icon-button board-star" aria-label={props.session.starred ? "Unstar session" : "Star session"}
        aria-pressed={props.session.starred} onClick={() => void props.actions().toggleFavorite({ kind: "session", sessionId: props.session.id })}>
        <Icon name="star" />
      </Button>
      <Button class="button icon-button board-collapse" aria-label={props.collapsed ? "Restore card" : "Collapse card"}
        title={props.collapsed ? "Restore card" : "Collapse card"} aria-expanded={!props.collapsed} aria-controls={previewId}
        onClick={() => props.change({ collapsed: !props.collapsed })}><Icon name="chevron" /></Button>
      <span class="board-panel-meta" title={props.session.status}>{props.session.status}</span>
      <BoardPopover label="Card actions" icon="more" dismissOnAction>
        <dl class="board-session-details">
          <dt>Machine</dt><dd>{props.session.machineName}</dd>
          <Show when={props.session.model}><dt>Model</dt><dd>{props.session.model}</dd></Show>
          <dt>Updated</dt><dd><time dateTime={props.session.updatedAt}>{new Date(props.session.updatedAt).toLocaleString()}</time></dd>
        </dl>
        <div class="board-option-actions">
          <Button class="button" onClick={() => props.actions().selectSession(props.session.id)}>Open session</Button>
          <Button class="button" disabled={!historyControls()?.available || historyControls()?.reading}
            onClick={() => historyControls()?.refresh()}>Refresh history</Button>
          <Button class="button" onClick={() => props.change({ expanded: !props.card.expanded, collapsed: false })}>{props.card.expanded ? "Shrink card" : "Expand card"}</Button>
          <Show when={props.manual}>
            <Button class="button" disabled={props.first} onClick={() => props.move(-1)}>Move earlier</Button>
            <Button class="button" disabled={props.last} onClick={() => props.move(1)}>Move later</Button>
          </Show>
          <Button class="button" onClick={() => props.change({ width: undefined, height: undefined, expanded: false })}>Reset card size</Button>
        </div>
      </BoardPopover>
    </header>
    <div id={previewId} hidden={props.collapsed}>
      <Show when={visible() && !props.collapsed && props.active}
        fallback={<div class="board-conversation-placeholder" style={{ height: `${height() + 38}px` }} />}>
        <SessionConversation sessionId={props.session.id} title={props.session.title} height={height()} active={props.active}
          services={props.actions().panels} onControls={setHistoryControls} />
      </Show>
      <PaneResize label="Resize conversation height" controls={previewId} width={height()} min={100} max={640} orientation="horizontal"
        preferred={props.card.height ?? null} disabled={props.collapsed} change={value => props.change({ height: value ?? undefined })} />
    </div>
    <PaneResize label="Resize card width" controls={panelId} width={width()}
      min={260} max={900} preferred={props.card.width ?? null} disabled={props.card.expanded}
      change={value => props.change({ width: value ?? undefined })} />
  </article>;
}
