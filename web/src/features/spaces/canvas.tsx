import { For, Show, batch, createEffect, createMemo, createSelector, createSignal, createUniqueId, on, onCleanup, onMount, type JSX } from "solid-js";
import type { SpaceDoc, SpaceNode } from "../../../../src/protocol/space-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Icon } from "../../components/index.ts";
import { fit, world, zoomAt, intersects, between, movingIds, moveItems, shownInFrame, initialCamera, createSite,
  revealTitleCamera, type Camera, type Point, type Rect } from "./geometry.ts";
import { readCamera, writeLocal } from "./local.ts";
import { SpaceCard } from "./card.tsx";
import { CanvasMenu, type CanvasMenuTarget } from "./canvas-menu.tsx";
import { kindLabel, kindIcon, type CanvasControls, type Commit, type CreateSite, type LiveSession, type NodeKind } from "./types.ts";
import "./canvas-ui.css";

interface Gesture {
  id: number; start: Point; camera: Camera; mode: "pan" | "select" | "move"; moved: boolean;
  node?: string; handle?: HTMLElement; ids: Set<string>; selection: string[]; additive: boolean; revision: number;
}
const middle = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const zero: Point = { x: 0, y: 0 };
const shifted = (p: Point, dx: number, dy: number) => ({ x: p.x + dx, y: p.y + dy });
const folded = (n: SpaceNode, frame: string) => Boolean(n.collapsed && (n.kind === "session" || n.kind === "frame" && n.id !== frame));
const controls = ".space-form-card,.space-node-actions,.space-decision,.session-conversation,button:not([data-space-handle]),a,input,textarea,select,[contenteditable]:not([contenteditable=false])";

export function SpaceCanvas(props: {
  doc: SpaceDoc; scope: string; selected: string[]; frame: string; busy: boolean; sessions: readonly LiveSession[];
  actions: () => ApplicationActions; select(ids: string[]): void; edit(n: SpaceNode): void; answer(n: SpaceNode): void; enterFrame(id: string): void;
  formNode?: SpaceNode; placingSession: boolean; form(): JSX.Element;
  commit: Commit; ready(api: CanvasControls): void; create(kind: NodeKind, site?: CreateSite): void; wall(site?: CreateSite): void;
  creating?: SpaceNode; editingTitle?: string | undefined;
  beginRename(id: string): void; rename(id: string, title: string): Promise<boolean>; endRename(): void; notice(message: string): void;
  settings(n: SpaceNode): void;
}) {
  let viewport!: HTMLDivElement, gesture: Gesture | undefined, suppress = false, mounted = false;
  let holdTimer: number | undefined, pointerType = "", heldTouch = false;
  const marker = createUniqueId(), pointers = new Map<number, Point>();
  let pointerOrigin = zero;
  let pinch: { midpoint: Point; span: number; camera: Camera } | undefined;
  const owner = props.scope, spaceId = props.doc.id;
  const [camera, setCamera] = createSignal<Camera>(readCamera(owner, spaceId) ?? initialCamera);
  const [size, setSize] = createSignal({ width: 0, height: 0 });
  const [awake, setAwake] = createSignal(!document.hidden);
  const [marqueeTool, setMarqueeTool] = createSignal(false);
  const [motion, setMotion] = createSignal<Gesture>();
  const [delta, setDelta] = createSignal<Point>(zero);
  const moving = createSelector(() => motion()?.revision === props.doc.revision ? motion()?.ids : undefined,
    (id: string, ids) => ids?.has(id) ?? false);
  const [marquee, setMarquee] = createSignal<Rect>();
  const [menu, setMenu] = createSignal<CanvasMenuTarget>();
  const nodes = createMemo(() => new Map(props.doc.nodes.map(n => [n.id, n])));
  const sessionMap = createMemo(() => new Map(props.sessions.map(s => [s.id, s])));
  const live = (n: SpaceNode) => {
    const s = n.sessionId && sessionMap().get(n.sessionId);
    return s && s.generation === n.generation ? s : undefined;
  };
  const members = createMemo(() => {
    const counts = new Map<string, number>();
    for (const n of props.doc.nodes) if (n.frameId) counts.set(n.frameId, (counts.get(n.frameId) ?? 0) + 1);
    return counts;
  });
  const visible = createMemo(() => props.doc.nodes.filter(n => shownInFrame(n, nodes(), props.frame)).map(n => n.id));
  const rect = (n: SpaceNode): Rect => {
    const d = moving(n.id) ? delta() : zero;
    return { x: d === zero ? n.x : Math.round(n.x + d.x), y: d === zero ? n.y : Math.round(n.y + d.y), width: n.width, height: folded(n, props.frame) ?
      Math.min(n.height, n.kind === "frame" ? 66 : 60) : n.height };
  };
  const cameraBounds = createMemo(() => ({
    ...world(camera(), { x: 0, y: 0 }), width: size().width / camera().zoom, height: size().height / camera().zoom,
  }));
  const previews = createMemo(() => {
    if (!awake()) return new Set<string>();
    return new Set(visible().filter(id => {
      const n = nodes().get(id)!;
      return n.kind === "session" && !n.collapsed && live(n) && intersects(n, cameraBounds());
    }));
  });
  const links = createMemo(() => {
    const ids = new Set(visible());
    return props.doc.links.filter(link => ids.has(link.from) && ids.has(link.to));
  });
  function line(fromId: string, toId: string) {
    const a = rect(nodes().get(fromId)!), b = rect(nodes().get(toId)!);
    const dx = (b.x + b.width / 2) - (a.x + a.width / 2), dy = (b.y + b.height / 2) - (a.y + a.height / 2);
    const edge = (r: Rect, sign: number) => {
      const k = .5 / Math.max(Math.abs(dx) / r.width, Math.abs(dy) / r.height, 1e-8);
      return { x: r.x + r.width / 2 + sign * dx * k, y: r.y + r.height / 2 + sign * dy * k };
    };
    const from = edge(a, 1), to = edge(b, -1);
    return { from, to, label: middle(from, to) };
  }
  const center = () => world(camera(), { x: size().width / 2, y: size().height / 2 });
  const formRect = (n: SpaceNode, zoom: number): Rect => ({
    x: n.x, y: n.y,
    width: Math.min(400, Math.max(160, (size().width - 16) / zoom)),
    height: Math.min(400, Math.max(120, (size().height - 56) / zoom)),
  });
  createEffect(on(() => props.formNode?.id, () => {
    const n = props.formNode;
    if (!n || !props.placingSession) return;
    const zoom = Math.max(.85, Math.min(1.25, camera().zoom)), r = formRect(n, zoom);
    const c = zoomAt(camera(), { x: n.x * camera().zoom + camera().x, y: n.y * camera().zoom + camera().y }, zoom);
    const x = Math.max(8, Math.min(n.x * zoom + c.x, size().width - r.width * zoom - 8));
    const y = Math.max(8, Math.min(n.y * zoom + c.y, size().height - r.height * zoom - 48));
    setCamera({ x: x - n.x * zoom, y: y - n.y * zoom, zoom });
  }));
  function focus(ids: string[]) {
    if (ids.length === 1 && ids[0] === props.frame) ids = visible();
    const boxes = ids.flatMap(id => { const n = nodes().get(id); return n ? [rect(n)] : []; });
    setCamera(fit(boxes, size().width, size().height));
  }
  const zoom = (factor: number) => setCamera(c => zoomAt(c, { x: size().width / 2, y: size().height / 2 }, c.zoom * factor));
  function pick(id: string, add: boolean) {
    props.select(add ? props.selected.includes(id) ? props.selected.filter(x => x !== id) : [...props.selected, id] : [id]);
  }
  function local(event: MouseEvent | PointerEvent) {
    const box = viewport.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }
  const pointerPoint = (e: PointerEvent) => ({ x: e.clientX - pointerOrigin.x, y: e.clientY - pointerOrigin.y });
  function contacts() {
    const [a, b] = pointers.values();
    return a && { midpoint: b ? middle(a, b) : a, span: b ? distance(a, b) : 0 };
  }
  function rebasePinch() {
    const pair = contacts();
    pinch = pair && { ...pair, camera: camera() };
  }
  const itemElement = (id: string) => viewport.querySelector<HTMLElement>(`[data-space-node="${CSS.escape(id)}"]`);
  function focusItem(id?: string) {
    (id && itemElement(id)?.querySelector<HTMLElement>(".space-node-pick") || viewport).focus({ preventScroll: true });
  }
  function revealTitle(id: string) {
    const n = nodes().get(id);
    if (!n) return;
    const field = itemElement(id)?.querySelector(".space-card-title")?.getBoundingClientRect();
    const box = viewport.getBoundingClientRect(), c = camera();
    const title = field ? { ...world(c, { x: field.left - box.left, y: field.top - box.top }),
      width: field.width / c.zoom, height: field.height / c.zoom } : { x: n.x + 12, y: n.y + 30, width: n.width - 24, height: 24 };
    setCamera(revealTitleCamera(c, title, box.width, box.height));
  }
  function dismiss(target: CanvasMenuTarget, restore: boolean) {
    if (target !== menu()) return;
    setMenu(undefined);
    if (restore) (target.opener.isConnected && target.opener.getClientRects().length ? target.opener : viewport).focus({ preventScroll: true });
  }
  function openCreate(anchor: HTMLElement) {
    if (props.busy) return;
    const current = menu();
    if (current?.opener === anchor) { dismiss(current, true); return; }
    setMenu({ opener: anchor, revision: props.doc.revision, frame: props.frame });
  }
  function atPoint(p: Point) {
    if (props.busy) return;
    const b = viewport.getBoundingClientRect();
    setMenu({ opener: viewport, client: { x: b.left + p.x, y: b.top + p.y }, site: createSite(camera(), p, nodes(), props.frame),
      revision: props.doc.revision, frame: props.frame });
  }
  function blank(target: EventTarget | null) {
    if (!(target instanceof Element) || !viewport.contains(target) || target.closest(`${controls},button,[data-space-handle]`)) return false;
    const node = target.closest<HTMLElement>("[data-space-node]");
    return !node || node.dataset.kind === "frame" && node.dataset.folded !== "true";
  }
  function cancelHold() { window.clearTimeout(holdTimer); holdTimer = undefined; }
  function contextAt(p: Point) {
    cancelHold();
    if (pinch || gesture?.moved) return;
    gesture = undefined; suppress = pointers.size > 0;
    heldTouch = suppress && pointerType === "touch";
    atPoint(p);
  }
  function context(e: MouseEvent) {
    if (e.defaultPrevented) return;
    if (pinch) { e.preventDefault(); e.stopPropagation(); return; }
    const target = e.target instanceof Element ? e.target : undefined;
    const card = target && !target.closest(controls) && target.closest<HTMLElement>("[data-space-node]");
    if (card && !props.busy && !gesture?.moved) {
      const id = card.dataset.spaceNode!;
      e.preventDefault(); e.stopPropagation();
      cancelHold();
      gesture = undefined; suppress = pointers.size > 0;
      heldTouch = suppress && pointerType === "touch";
      const n = nodes().get(id);
      if (n) props.settings(n);
      return;
    }
    if (!blank(e.target)) return;
    e.preventDefault(); e.stopPropagation();
    const touch = (e as PointerEvent).pointerType === "touch" || pointers.size && pointerType === "touch";
    if (!touch || holdTimer !== undefined) contextAt(local(e));
  }
  function start(e: PointerEvent) {
    const target = e.target as Element;
    if (!viewport.contains(target) || pointers.size || e.pointerType === "touch" && !e.isPrimary ||
      e.button !== 0 && e.button !== 1 || target.closest(controls)) return;
    const id = target.closest<HTMLElement>("[data-space-node]")?.dataset.spaceNode;
    if (id && (!target.closest("[data-space-handle]") || props.busy)) return;
    heldTouch = false;
    pointerType = e.pointerType;
    pointerOrigin = viewport.getBoundingClientRect();
    const p = pointerPoint(e);
    pointers.set(e.pointerId, p);
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    const mode = e.button === 1 ? "pan" : id ? "move" : marqueeTool() || additive ? "select" : "pan";
    gesture = { id: e.pointerId, start: p, camera: camera(), moved: false, mode, node: id,
      ids: movingIds(props.doc.nodes, id && !props.selected.includes(id) ? additive ? [...props.selected, id] : [id] : props.selected),
      selection: [...props.selected], additive, revision: props.doc.revision };
    // Grabbing a handle must not blur an editor and race its save against the move.
    if (mode === "move" && document.activeElement?.closest(".space-node") && viewport.contains(document.activeElement) &&
      document.activeElement.matches("textarea,input")) {
      e.preventDefault();
      gesture.handle = target.closest<HTMLElement>("[data-space-node]")?.querySelector(".space-node-pick") ?? undefined;
    }
    if (!id) { viewport.setPointerCapture(e.pointerId); viewport.focus({ preventScroll: true }); }
    else (target.closest("[data-space-handle]") ?? target).setPointerCapture(e.pointerId);
    if (e.pointerType === "touch" && e.isPrimary && e.button === 0 && blank(target) && !props.busy) {
      holdTimer = window.setTimeout(() => contextAt(p), 550);
    }
    if (e.button === 1) e.preventDefault();
  }
  function interrupt() {
    cancelHold();
    if (gesture && motion() === gesture) setMotion(undefined);
    gesture = undefined; setMarquee(undefined); suppress = true;
  }
  function cancelPointers() {
    if (!pointers.size) return;
    interrupt(); pointers.clear(); pinch = undefined; heldTouch = false;
  }
  function anotherPointer(e: PointerEvent) {
    if (!pointers.size) { suppress = false; return; }
    if (pointers.has(e.pointerId)) return;
    cancelHold();
    if (pointerType !== "touch" || e.pointerType !== "touch" || !gesture && !pinch) return;
    if (!(e.target instanceof Node) || !viewport.contains(e.target)) {
      if (gesture) interrupt();
      return;
    }
    // The first contact owns the stream. A second may land on a control, but must
    // never activate it or finish a card drop, even if it stops pointerdown bubbling.
    e.preventDefault(); e.stopPropagation();
    if (pointers.size === 2) return;
    interrupt();
    pointers.set(e.pointerId, pointerPoint(e));
    for (const id of pointers.keys()) viewport.setPointerCapture(id);
    rebasePinch();
  }
  function move(e: PointerEvent) {
    if (!pointers.has(e.pointerId)) return;
    const p = pointerPoint(e); pointers.set(e.pointerId, p);
    if (pinch) {
      const { midpoint, span } = contacts()!;
      setCamera(zoomAt(pinch.camera, pinch.midpoint, pinch.camera.zoom * (pinch.span ? span / pinch.span : 1), midpoint));
      if (!pinch.span && span) rebasePinch();
      return;
    }
    const g = gesture;
    if (!g || g.id !== e.pointerId) return;
    if (!g.moved && distance(g.start, p) < 4) return;
    const dx = p.x - g.start.x, dy = p.y - g.start.y;
    if (!g.moved) {
      cancelHold();
      g.moved = true;
    }
    if (g.mode === "pan") setCamera({ ...g.camera, ...shifted(g.camera, dx, dy) });
    else if (g.mode === "select") setMarquee(between(world(g.camera, g.start), world(g.camera, p)));
    else if (!props.busy && props.doc.revision === g.revision) batch(() => {
      setDelta({ x: dx / g.camera.zoom, y: dy / g.camera.zoom }); setMotion(g);
    });
  }
  async function drop(g: Gesture, point: Point) {
    try {
      const d = { x: (point.x - g.start.x) / g.camera.zoom, y: (point.y - g.start.y) / g.camera.zoom };
      setDelta(d);
      if (d.x || d.y) await props.commit(moveItems(props.doc.nodes, g.ids, d), g.revision);
    } finally { if (motion() === g) setMotion(undefined); }
  }
  function end(e: PointerEvent, cancelled: boolean) {
    if (!pointers.delete(e.pointerId)) return;
    cancelHold();
    if (pinch) {
      // The remaining finger can pan, but cannot revert to moving an item.
      rebasePinch(); suppress = true; heldTouch = !cancelled;
      return;
    }
    const g = gesture, box = marquee();
    gesture = undefined; setMarquee(undefined);
    if (!g) return;
    if (cancelled) { if (motion() === g) setMotion(undefined); suppress = true; return; }
    suppress = g.moved;
    if (!g.moved) g.handle?.focus({ preventScroll: true });
    if (!g.moved && !g.node && !g.additive) props.select([]);
    if (g.mode === "select" && box) {
      const hits = visible().filter(id => {
        const n = nodes().get(id)!;
        // A frame surrounding the marquee is not itself a selection target.
        return intersects(n.kind === "frame" ? { ...rect(n), height: 56 } : rect(n), box);
      });
      props.select([...new Set([...(g.additive ? g.selection : []), ...hits])]);
    } else if (g.mode === "move" && g.moved) {
      if (props.doc.revision !== g.revision) {
        if (motion() === g) setMotion(undefined);
        props.notice("The space changed during this move. Check the positions and move again.");
      } else if (motion() === g) void drop(g, pointerPoint(e));
    }
  }
  function cancelMove(e: KeyboardEvent) {
    if (e.key === "Escape" && gesture?.mode === "move") {
      e.preventDefault(); e.stopPropagation();
      if (motion() === gesture) setMotion(undefined);
      gesture = undefined; suppress = true;
    }
  }
  function key(e: KeyboardEvent) {
    const pick = e.target instanceof HTMLElement && e.target.matches(".space-node-pick") ? e.target : undefined;
    if (pick && (e.key === "F2" || e.key === "Enter" && pick.getAttribute("aria-pressed") === "true")) {
      e.preventDefault(); e.stopPropagation();
      const id = pick.closest<HTMLElement>("[data-space-node]")?.dataset.spaceNode, n = id && nodes().get(id);
      if (!e.repeat && !props.busy && n) {
        if (e.key === "F2") props.beginRename(n.id);
        else { props.select([n.id]); props.edit(n); }
      }
      return;
    }
    if (pick && (e.key === "ContextMenu" || e.key === "F10" && e.shiftKey)) {
      e.preventDefault(); e.stopPropagation();
      const box = pick.getBoundingClientRect();
      pick.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 12, clientY: box.bottom }));
      return;
    }
    if (pick && e.key === "Escape") { props.select([]); focusItem(); e.preventDefault(); return; }
    if (e.target !== viewport) return;
    if (e.key === "ContextMenu" || e.key === "Menu" || e.key === "F10" && e.shiftKey) {
      e.preventDefault(); e.stopPropagation();
      if (!e.repeat) atPoint({ x: size().width / 2, y: size().height / 2 });
      return;
    }
    const step = e.shiftKey ? 100 : 32;
    const delta: Record<string, Point> = { ArrowRight: { x: step, y: 0 }, ArrowLeft: { x: -step, y: 0 }, ArrowDown: { x: 0, y: step }, ArrowUp: { x: 0, y: -step } };
    if (delta[e.key]) {
      const d = delta[e.key]!;
      if (e.altKey && props.selected.length && !props.busy) void props.commit(moveItems(props.doc.nodes, movingIds(props.doc.nodes, props.selected), d));
      else setCamera(c => ({ ...c, x: c.x - d.x, y: c.y - d.y }));
    } else if (e.key === "+" || e.key === "=") zoom(1.25);
    else if (e.key === "-") zoom(.8);
    else if (e.key === "Home") focus(visible());
    else if (e.key === "Escape") { props.select([]); setMarqueeTool(false); }
    else return;
    e.preventDefault();
  }
  onMount(() => {
    const measure = () => setSize({ width: viewport.clientWidth, height: viewport.clientHeight });
    measure(); const ro = new ResizeObserver(measure); ro.observe(viewport);
    if (!readCamera(owner, spaceId)) focus(visible());
    props.ready({ center, bounds: cameraBounds, fit: () => focus(visible()), focus, revealTitle, focusItem, openCreate,
      focusBody: id => itemElement(id)?.querySelector<HTMLTextAreaElement>(".space-body-field")?.focus({ preventScroll: true }), reveal(id) {
      const n = nodes().get(id); if (!n) return;
      const r = rect(n), b = cameraBounds();
      if (r.x < b.x || r.y < b.y || r.x + r.width > b.x + b.width || r.y + r.height > b.y + b.height) focus([id]);
    } }); mounted = true;
    function wheel(e: WheelEvent) {
      if ((e.target as Element).closest(".space-form-card, .space-body-field, textarea.space-text-field")) return;
      if ((e.target as Element).closest(".session-conversation") && !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      cancelHold();
      const current = menu(); if (current) dismiss(current, true);
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size().height : 1;
      if (e.ctrlKey || e.metaKey) setCamera(c => zoomAt(c, local(e), c.zoom * Math.exp(-e.deltaY * k * .008)));
      else setCamera(c => ({ ...c, x: c.x - (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * k, y: c.y - (e.shiftKey ? 0 : e.deltaY) * k }));
    }
    const captureClick = (e: MouseEvent) => { if (suppress && e.detail) { e.preventDefault(); e.stopPropagation(); } };
    const captureLost = (e: PointerEvent) => { if (!viewport.hasPointerCapture(e.pointerId)) end(e, true); };
    // Cancel the browser's fling once we own the drag; its tap-to-stop otherwise consumes the next control tap.
    const touchMove = (e: TouchEvent) => { if ((pinch || gesture?.moved) && e.cancelable) e.preventDefault(); };
    // A long press synthesizes a mouse down on release, which would focus the canvas and dismiss its menu.
    const touchEnd = (e: TouchEvent) => { if (heldTouch && e.cancelable) e.preventDefault(); heldTouch = false; };
    viewport.addEventListener("touchmove", touchMove, { passive: false });
    viewport.addEventListener("touchend", touchEnd, { passive: false });
    viewport.addEventListener("keydown", cancelMove, true);
    document.addEventListener("pointerdown", anotherPointer, true);
    viewport.addEventListener("click", captureClick, true); document.addEventListener("lostpointercapture", captureLost, true);
    const visibility = () => { setAwake(!document.hidden); if (document.hidden) cancelPointers(); };
    window.addEventListener("blur", cancelPointers);
    viewport.addEventListener("wheel", wheel, { passive: false }); document.addEventListener("visibilitychange", visibility);
    onCleanup(() => { cancelHold(); ro.disconnect(); viewport.removeEventListener("wheel", wheel); document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("blur", cancelPointers);
      viewport.removeEventListener("click", captureClick, true); document.removeEventListener("lostpointercapture", captureLost, true);
      document.removeEventListener("pointerdown", anotherPointer, true);
      viewport.removeEventListener("touchmove", touchMove);
      viewport.removeEventListener("touchend", touchEnd);
      viewport.removeEventListener("keydown", cancelMove, true);
      writeLocal(owner, `camera.${spaceId}`, JSON.stringify(camera())); });
  });
  createEffect(() => {
    const c = camera();
    if (!mounted) return;
    const timer = setTimeout(() => writeLocal(owner, `camera.${spaceId}`, JSON.stringify(c)), 300);
    onCleanup(() => clearTimeout(timer));
  });
  createEffect(() => {
    const t = menu();
    if (t && (props.busy || props.doc.revision !== t.revision || props.frame !== t.frame || !awake())) dismiss(t, true);
  });
  return <div class="space-stage">
    <div class="space-viewport space-grid" ref={viewport} role="region" aria-label="Space canvas" tabIndex={0} data-tool={marqueeTool() ? "select" : "pan"}
      aria-keyshortcuts="Shift+F10" aria-description="Drag empty canvas to pan; Shift-drag to select. Use two fingers to pan and pinch to zoom. Right-click, long press, or press Shift+F10 to create here. Arrow keys pan, Alt+arrows move selection, plus and minus zoom, Home fits."
      style={{ "background-position": `${camera().x}px ${camera().y}px`, "background-size": `${24 * camera().zoom}px ${24 * camera().zoom}px` }}
      onPointerDown={start} onPointerMove={move} onPointerUp={e => end(e, false)} onPointerCancel={e => end(e, true)}
      on:contextmenu={context} on:keydown={key}>
      <div class="space-world" style={{ transform: `translate(${camera().x}px, ${camera().y}px) scale(${camera().zoom})` }}>
        <svg class="space-links" width="1" height="1" aria-hidden="true">
          <defs><marker id={marker} viewBox="0 0 8 8" refX="8" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0 0 L8 4 L0 8 z" /></marker></defs>
          <For each={links()}>{l => {
            const edge = createMemo(() => line(l.from, l.to));
            return <g data-space-link={l.id}><line x1={edge().from.x} y1={edge().from.y} x2={edge().to.x} y2={edge().to.y} marker-end={`url(#${marker})`}/>
              <text x={edge().label.x} y={edge().label.y} dominant-baseline="central" text-anchor="middle">{l.label}</text></g>;
          }}</For>
        </svg>
        <For each={visible().filter(id => id !== props.formNode?.id)}>{id => {
          const n = () => nodes().get(id)!;
          return <SpaceCard node={n()} rect={rect(n())} actions={props.actions} selected={props.selected.includes(id)} moving={moving(id)} busy={props.busy} revision={props.doc.revision} commit={props.commit}
            memberCount={members().get(id) ?? 0} live={live(n())} conversation={previews().has(id)}
            focused={id === props.frame} folded={folded(n(), props.frame)} enterFrame={() => props.enterFrame(id)}
            select={add => pick(id, add)} settings={() => props.settings(n())} answer={() => props.answer(n())} renaming={props.editingTitle === id}
            beginRename={() => props.beginRename(id)} rename={title => props.rename(id, title)} endRename={props.endRename}
            fold={() => void props.commit([{ type: "update", id, patch: { collapsed: !n().collapsed } }])} />;
        }}</For>
        <Show when={props.formNode} keyed>{n => <article class="space-node space-form-card"
          data-space-node={n.id} data-kind={n.kind} aria-label={`${kindLabel[n.kind]}: ${n.title || "New session"}`}
          style={{ transform: `translate(${n.x}px, ${n.y}px)`, width: `${props.placingSession ? formRect(n, camera().zoom).width : n.width}px`,
            height: `${props.placingSession ? formRect(n, camera().zoom).height : n.height}px` }}>
          {props.form()}
        </article>}</Show>
        <Show when={props.creating && !props.formNode && !nodes().has(props.creating.id) && props.creating}>{n =>
          <div class="space-node space-pending" data-space-pending={n().id} data-kind={n().kind} role="status"
            style={{ transform: `translate(${n().x}px, ${n().y}px)`, width: `${n().width}px`, height: `${n().height}px` }}>
            <span><Icon name={kindIcon[n().kind]} />Creating {kindLabel[n().kind].toLowerCase()}…</span>
          </div>
        }</Show>
        <Show when={marquee()}>{b => <div class="space-marquee" style={{ left: `${b().x}px`, top: `${b().y}px`,
          width: `${b().width}px`, height: `${b().height}px` }} />}</Show>
      </div>
    </div>
    <div class="space-navigation" role="toolbar" aria-label="Canvas navigation">
      <button type="button" aria-label="Select items" aria-pressed={marqueeTool()} title="Drag a selection rectangle"
        onClick={() => setMarqueeTool(v => !v)}><Icon name="grid" /></button>
      <i /><button type="button" title="Zoom out" aria-label="Zoom out" onClick={() => zoom(.8)}><Icon name="minus" /></button>
      <output aria-label="Zoom level">{Math.round(camera().zoom * 100)}%</output>
      <button type="button" title="Zoom in" aria-label="Zoom in" onClick={() => zoom(1.25)}><Icon name="plus" /></button><i />
      <button type="button" onClick={() => focus(visible())} title="Fit canvas" aria-label="Fit canvas"><Icon name="fit" /></button>
    </div>
    <Show when={menu()} keyed>{t => <CanvasMenu target={t} wallAvailable={Boolean(props.sessions.length)} dismiss={restore => dismiss(t, restore)}
      choose={kind => {
        if (menu() !== t || props.busy || t.revision !== props.doc.revision || t.frame !== props.frame) return;
        dismiss(t, true);
        if (kind === "wall") props.wall(t.site); else props.create(kind, t.site);
      }} />}</Show>
  </div>;
}
