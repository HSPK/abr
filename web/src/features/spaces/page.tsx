import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { SpaceDoc, SpaceNode, SpaceOp } from "../../../../src/protocol/space-protocol.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { view } from "../../app/state.ts";
import { Icon } from "../../components/index.ts";
import { commandId } from "../../shared/command-id.ts";
import { SpaceCanvas } from "./canvas.tsx";
import { handoffContext } from "./handoff.ts";
import { spaceDocuments } from "./documents.ts";
import { InlineForm, Handoff, PinForm } from "./forms.tsx";
import { DecisionForm } from "./decision.tsx";
import { canReceiveContext, sessionToken } from "./session.ts";
import { ItemEditor } from "./item-editor.tsx";
import { SelectControl } from "../../components/select-control.tsx";
import { SelectionForm } from "./selection-form.tsx";
import { SpaceOptions } from "./options.tsx";
import { itemCreation } from "./creation.ts";
import { CardSettings, type CardAction } from "./card-settings.tsx";
import { extent, place, shownInFrame } from "./geometry.ts";
import { focusTarget } from "./local.ts";
import { newNode, type CanvasControls, type CreateSite, type LiveSession, type NodeKind } from "./types.ts";
import "./style.css";

type SelectionSurface = { type: "settings" | "group" | "link" | "remove" | "handoff"; item: SpaceNode; ids: string[]; revision: number };
type Surface = SelectionSurface | { type: "pin"; item: SpaceNode; site?: CreateSite; revision: number } |
  { type: "wall"; sessions: LiveSession[]; revision: number; site?: CreateSite } | { type: "item" | "decision"; item: SpaceNode; revision: number };
export function SpacesPage(props: { actions: () => ApplicationActions }) {
  return <section id="spaces-page" role="tabpanel" aria-labelledby="spaces-tab" hidden={view.page !== "spaces"} class="page-panel spaces-page">
    <Show when={view.page === "spaces" && view.signedIn}><Workspace actions={props.actions} /></Show>
  </section>;
}
function Workspace(props: { actions: () => ApplicationActions }) {
  const scope = () => view.spaces.scope;
  const data = spaceDocuments(scope);
  const [surface, setSurface] = createSignal<Surface>();
  const [selected, setSelected] = createSignal<string[]>([]);
  const [frame, setFrame] = createSignal("");
  const [sending, setSending] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [hash, setHash] = createSignal(focusTarget());
  let canvas: CanvasControls | undefined, previous = "", appliedHash = "", alive = true;
  let creation: { title: string; requestId: string } | undefined;
  const doc = () => data.doc()!;
  const sessions = () => view.spaces.sessions;
  const busy = () => data.loading() || data.writing() || sending();
  const nodeMap = createMemo(() => new Map(data.doc()?.nodes.map(n => [n.id, n])));
  const picked = createMemo(() => selected().filter(id => nodeMap().has(id)));
  const items = itemCreation({ doc, frame, canvas: () => canvas, current: space => alive && data.doc()?.id === space,
    commit: data.commit, error: data.setError, notice: setNotice, select(id) {
      setSelected(id ? [id] : []);
      const node = id && nodeMap().get(id);
      if (node && frame() && !shownInFrame(node, nodeMap(), frame())) { setFrame(""); setFocusHash(); }
    } });
  const cardForm = () => { const s = surface(); return s && "item" in s ? s : undefined; };
  const wallForm = () => { const s = surface(); return s?.type === "wall" ? s : undefined; };
  let trigger: HTMLElement | undefined;
  function show(s: Surface) {
    if (busy() || surface()) return;
    trigger = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    data.setError(""); setNotice(""); setSurface(s);
  }
  function close() {
    if (busy()) return;
    const origin = trigger;
    const owner = cardForm()?.item.id;
    setSurface(undefined); data.setError("");
    queueMicrotask(() => {
      if (!alive) return;
      if (origin?.isConnected && origin !== document.body) origin.focus({ preventScroll: true });
      else canvas?.focusItem(owner);
    });
  }
  function setFocusHash(id?: string) {
    const url = new URL(location.href);
    if (id) url.hash = new URLSearchParams({ space: doc().id, frame: id }).toString();
    else if (focusTarget().space) url.hash = "";
    else return;
    appliedHash = id ? `${doc().id}:${id}` : "";
    history.replaceState(history.state, "", url); setHash(focusTarget());
  }
  function focus(id: string) {
    const n = nodeMap().get(id);
    if (!n) return;
    if (n.kind === "frame") { setFrame(id); setFocusHash(id); }
    else if (!shownInFrame(n, nodeMap(), frame())) {
      setFrame(n.frameId ?? ""); setFocusHash(n.frameId);
    }
    setSelected([id]); requestAnimationFrame(() => { if (alive) canvas?.focus([id]); });
  }
  function edit(n: SpaceNode, type?: "item" | "decision") {
    if (busy() || surface()) return;
    setSelected([n.id]);
    if (type) show({ type, item: { ...n }, revision: doc().revision });
    else if (n.kind === "session" || n.collapsed && n.kind === "frame") items.beginRename(n.id);
    else canvas?.focusBody(n.id);
  }
  function add(kind: NodeKind, site?: CreateSite) {
    if (busy() || surface()) return;
    if (kind === "session") show({ type: "pin", site, item: items.position(kind, site), revision: doc().revision });
    else void items.add(kind, site);
  }
  function settings(item: SpaceNode) {
    if (busy() || surface()) return;
    const ids = picked().includes(item.id) ? [...picked()] : [item.id];
    setSelected(ids);
    show({ type: "settings", item, ids, revision: doc().revision });
  }
  function choose(s: SelectionSurface, type: CardAction) {
    if (surface() !== s || busy() || s.revision !== doc().revision) return;
    setSurface({ ...s, type });
  }
  function copyLink(frameId?: string) {
    const url = new URL(location.pathname, location.origin);
    const target = new URLSearchParams({ space: doc().id });
    if (frameId) target.set("frame", frameId);
    url.hash = target.toString();
    void props.actions().copy(url.href, frameId ? "Focus link" : "Space link", setNotice);
  }
  async function apply(ops: SpaceOp[], revision: number, done?: () => void) {
    if (!await data.commit(ops, revision) || !alive) return;
    setSurface(undefined); done?.();
  }
  function finish(id: string) {
    const before = cardForm()?.item, saved = nodeMap().get(id);
    setSurface(undefined); setSelected([id]);
    if (saved && frame() && !shownInFrame(saved, nodeMap(), frame())) { setFrame(""); setFocusHash(); }
    requestAnimationFrame(() => { if (alive) {
      if (saved?.x !== before?.x || saved?.y !== before?.y) canvas?.reveal(id);
      canvas?.focusItem(id);
    } });
  }
  function group(ids: string[], title: string, revision: number) {
    const items = ids.map(id => nodeMap().get(id)).filter((n): n is SpaceNode => Boolean(n && n.kind !== "frame"));
    const bounds = extent(items);
    if (!bounds || items.length !== ids.length) return;
    const n: SpaceNode = { ...newNode("frame", bounds), title, x: bounds.x - 24, y: bounds.y - 78,
      width: bounds.width + 48, height: bounds.height + 102 };
    void apply([{ type: "add", node: n }, ...items.map(item => ({ type: "update" as const, id: item.id, patch: { frameId: n.id } }))],
      revision, () => { setFrame(""); setFocusHash(); setSelected([n.id]); canvas?.focus([n.id]); });
  }
  function wall(sources: LiveSession[], revision: number, site?: CreateSite) {
    const center = canvas?.center() ?? { x: 0, y: 0 };
    const cols = Math.min(3, sources.length), width = 24 + cols * 382, height = 88 + Math.ceil(sources.length / cols) * 380;
    const n = { ...newNode("frame", center), title: "Session wall", x: Math.round(center.x - width / 2),
      y: Math.round(center.y - height / 2), width, height };
    if (site) { Object.assign(n, site.point); if (site.frameId) n.frameId = site.frameId; }
    else Object.assign(n, place(n, doc().nodes, canvas?.bounds()) ?? place(n, doc().nodes));
    const cards: SpaceOp[] = sources.map((s, i) => ({ type: "add", node: { ...newNode("session", center),
      frameId: n.id, sessionId: s.id, generation: s.generation, title: s.title, width: 364, height: 360,
      x: n.x + 22 + i % cols * 382, y: n.y + 70 + Math.floor(i / cols) * 380 } }));
    void apply([{ type: "add", node: n }, ...cards], revision, () => focus(n.id));
  }
  async function send(s: LiveSession, m: Extract<Surface, { ids: string[] }>) {
    if (busy() || !data.doc()) return;
    const d = doc(), bound = { id: s.id, generation: s.generation };
    const current = () => alive && view.signedIn && view.page === "spaces" && surface() === m &&
      doc().id === d.id && doc().revision === m.revision && m.ids.every(id => picked().includes(id)) &&
      picked().length === m.ids.length && sessions().some(row => row.id === bound.id && row.generation === bound.generation &&
        canReceiveContext(row));
    if (!current()) { data.setError("Selection or destination changed. Review the current space before handing off."); return; }
    setSending(true); data.setError("");
    try { await handoffContext(d, m.ids, bound, current);
      if (alive) { setSurface(undefined); setNotice("Context submitted to the session."); } }
    catch (e) { if (alive) data.setError(e instanceof Error ? e.message : "Handoff failed. Nothing was resent."); }
    finally { if (alive) setSending(false); }
  }
  createEffect(() => {
    const d = data.doc(); if (!d) return;
    if (previous !== d.id) {
      previous = d.id; appliedHash = ""; setSelected([]); setFrame(""); items.reset();
      setNotice("");
    }
    if (frame() && !d.nodes.some(n => n.kind === "frame" && n.id === frame())) setFrame("");
    const h = hash();
    if (h.space === d.id && h.frame && appliedHash !== `${h.space}:${h.frame}`) {
      appliedHash = `${h.space}:${h.frame}`;
      if (d.nodes.some(n => n.kind === "frame" && n.id === h.frame)) {
        setFrame(h.frame); setSelected([h.frame]);
        requestAnimationFrame(() => { if (alive) canvas?.focus([h.frame]); });
      } else setNotice("The linked frame is not in this space.");
    }
  });
  onMount(() => {
    const changed = () => {
      const target = focusTarget();
      if (surface() || items.editing()) { setNotice("Finish the current edit before following a focus link."); return; }
      appliedHash = ""; setHash(target);
      if (target.space && target.space !== previous) void data.open(target.space);
      if (!target.frame) setFrame("");
    };
    window.addEventListener("hashchange", changed);
    onCleanup(() => { alive = false; window.removeEventListener("hashchange", changed); });
  });
  const locked = () => busy() || Boolean(surface());
  createEffect(() => {
    if (!notice()) return;
    const timer = setTimeout(() => setNotice(""), 4000);
    onCleanup(() => clearTimeout(timer));
  });
  async function create() {
    if (locked()) return;
    if (!creation) {
      const titles = new Set(data.list().map(s => s.title));
      let n = 1;
      while (titles.has(`Space ${n}`)) n++;
      creation = { title: `Space ${n}`, requestId: commandId() };
    }
    if (await data.create(creation.title, creation.requestId)) {
      creation = undefined; setFocusHash(); canvas?.focusItem();
    }
  }
  function reviewWall(site?: CreateSite) {
    show({ type: "wall", revision: doc().revision, site, sessions: sessions().slice(0, 12).map(s => ({ ...s })) });
  }
  return <div class="space-shell" onKeyDown={e => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z" && !locked() && items.canUndo() &&
        (e.target as Element).matches(".space-viewport,.space-node-pick")) { e.preventDefault(); void items.undo(); }
  }}>
    <header class="panel-header space-top">
      <span class="space-brand"><Icon name="spaces" /><span>Spaces</span></span>
      <Show when={data.list().length}><span class="space-top-divider" aria-hidden="true">/</span>
        <SelectControl id="space-switcher" label="Space" value={data.doc()?.id} disabled={locked()}
          sameWidth={false} contentClass="space-switch-menu"
          options={data.list().map(s => ({ value: s.id, label: s.title }))}
          onChange={async id => { if (id && await data.open(id)) { creation = undefined; setFocusHash(); } }} /></Show>
      <button type="button" class="space-icon" aria-label="New space" title="New space" disabled={locked()} onClick={() => void create()}><Icon name="new-space" /></button>
      <div class="space-top-actions">
        <Show when={items.canUndo() && !surface()}><button class="space-icon" type="button" aria-label="Undo creation" title="Undo creation"
          disabled={busy()} onClick={() => void items.undo()}><Icon name="undo" /></button></Show>
        <Show when={data.doc()}><button type="button" class="space-icon" aria-label="Add item" title="Add item" aria-haspopup="menu" aria-expanded="false" disabled={locked()}
          onClick={e => canvas?.openCreate(e.currentTarget)}><Icon name="plus" /></button></Show>
        <SpaceOptions disabled={locked() || !data.doc()} wallAvailable={Boolean(sessions().length)}
          fit={() => canvas?.fit()} copy={() => copyLink()} wall={() => reviewWall()} />
      </div>
    </header>
    <Show when={data.error() && !wallForm() && !cardForm()}><div role="alert" class="space-banner">{data.error()}
      <button type="button" class="button compact" disabled={busy()} onClick={() => void data.refresh()}>Reload space data</button></div></Show>
    <Show when={data.doc()?.id} keyed fallback={<div class="space-main space-grid" role="region" aria-label="Space canvas"
      aria-busy={data.loading()} />}>
      {_id => <>
        <Show when={frame()}><div class="space-focus-bar"><Icon name="grid" /><b>{nodeMap().get(frame())?.title}</b><span>Focused frame</span>
          <button type="button" class="space-icon" aria-label="Show whole space" title="Show whole space" disabled={locked()} onClick={() => { setFrame(""); setFocusHash(); canvas?.fit(); }}><Icon name="fit" /></button></div></Show>
        <div class="space-main">
          <SpaceCanvas doc={doc()} scope={scope()} selected={picked()} select={ids => { if (!surface()) setSelected(ids); }} sessions={sessions()} frame={frame()}
            actions={props.actions} edit={edit} answer={n => edit(n, "decision")} enterFrame={id => { if (!locked()) focus(id); }} ready={api => { canvas = api; }} commit={data.commit}
            formNode={cardForm()?.item} placingSession={cardForm()?.type === "pin"} form={() => <Show when={cardForm()} keyed>{s => {
              if (s.type === "settings") return <CardSettings count={s.ids.length} busy={busy()} stale={s.revision !== doc().revision}
                frame={s.ids.length === 1 && s.item.kind === "frame"} groupable={s.ids.length < 64 && s.ids.every(id => nodeMap().get(id)?.kind !== "frame")}
                links={s.ids.length !== 1 ? [] : doc().links.filter(l => l.from === s.item.id || l.to === s.item.id).map(l => ({ id: l.id,
                  label: `${nodeMap().get(l.from)?.title} → ${l.label} → ${nodeMap().get(l.to)?.title}` }))}
                choose={type => choose(s, type)} unlink={id => void apply([{ type: "unlink", id }], s.revision, () => canvas?.focusItem(s.item.id))}
                copy={() => { copyLink(s.item.id); close(); }} error={data.error()} close={close} />;
              if (s.type === "group" || s.type === "link") return <SelectionForm type={s.type} busy={busy()} stale={s.revision !== doc().revision}
                error={data.error()} context={s.type === "link" ? s.ids.map(id => nodeMap().get(id)?.title).join(" → ") : ""}
                close={close} submit={value => {
                  if (s.type === "group") group(s.ids, value, s.revision);
                  else void apply([{ type: "link", link: { id: commandId(), from: s.ids[0]!, to: s.ids[1]!, label: value } }], s.revision, () => canvas?.focusItem(s.ids[0]));
                }} />;
              if (s.type === "handoff") return <InlineForm title="Hand off context" busy={busy()} close={close}>
                <Handoff sessions={sessions()} selected={s.ids.flatMap(id => nodeMap().get(id) ?? [])}
                  disabled={busy() || s.revision !== doc().revision} send={dest => send(dest, s)} close={close}
                  error={data.error() || (s.revision !== doc().revision ? "Space changed. Close and review the selection before handing off." : "")} />
              </InlineForm>;
              if (s.type === "remove") return <InlineForm title="Remove selection" busy={busy()} close={close}>
                <form class="space-form" onSubmit={e => {
                  e.preventDefault(); if (!busy() && s.revision === doc().revision) void apply(s.ids.map(id => ({ type: "remove", id })), s.revision,
                    () => { setSelected([]); canvas?.focusItem(); });
                }}>
                  <p>Remove {s.ids.length} selected item{s.ids.length === 1 ? "" : "s"} and attached relationships from this space? Sessions themselves are not affected.</p>
                  <Show when={data.error() || s.revision !== doc().revision}><p role="alert" class="space-warning">{data.error() || "Space changed. Cancel and review the selection."}</p></Show>
                  <footer><button type="button" class="button" disabled={busy()} onClick={close}><Icon name="close" />Cancel</button>
                    <button class="button space-primary" type="submit" disabled={busy() || s.revision !== doc().revision}><Icon name="trash" />Remove items</button></footer>
                </form>
              </InlineForm>;
              if (s.type === "item") return <ItemEditor initial={s.item} revision={s.revision} doc={doc()} sessions={sessions()}
                save={data.commit} refresh={data.refresh} busy={busy()} error={data.error()} done={finish} close={close} />;
              if (s.type === "decision") return <DecisionForm initial={s.item} node={nodeMap().get(s.item.id)} revision={doc().revision}
                commit={data.commit} busy={busy()} close={close} />;
              if (s.type === "pin") return <PinForm sessions={sessions()} busy={busy()} stale={s.revision !== doc().revision}
                error={data.error()} close={close} pin={async choice => {
                  if (busy() || surface() !== s || s.revision !== doc().revision) return;
                  const target = sessions().find(row => sessionToken(row) === sessionToken(choice));
                  if (target && await items.add("session", s.site, target, s.item)) {
                    setSurface(undefined); queueMicrotask(() => canvas?.focusItem(s.item.id));
                  }
                }} />;
            }}</Show>}
            busy={locked()} notice={setNotice} create={add} settings={settings}
            creating={items.pending()} editingTitle={items.editing()?.id} beginRename={items.beginRename} rename={items.rename} endRename={items.endRename}
            wall={reviewWall} />
          <span role="status" class="space-feedback">{notice()}</span>
        </div>
      </>}
    </Show>
    <Show when={wallForm()} keyed>{m => <InlineForm class="space-review-strip" busy={busy()} title="Session wall" close={close}>
      <form class="space-form" onSubmit={e => {
        e.preventDefault(); if (busy()) return;
        wall(m.sessions, m.revision, m.site);
      }}>
        <p>Add a frame with {m.sessions.length} session pins. This snapshot includes up to 12 registered sessions; it does not start or message them.</p>
        <ul class="space-preview-list"><For each={m.sessions}>{s => <li>{s.title} · {s.machineName}</li>}</For></ul>
        <Show when={data.error() || "revision" in m && m.revision !== doc().revision}>
          <p class="space-warning" role="alert">{data.error() || "Space changed. Cancel and review the selection before continuing."}</p></Show>
        <footer><button type="button" class="button" disabled={busy()} onClick={close}><Icon name="close" />Cancel</button>
          <button type="submit" class="button space-primary" disabled={busy() || m.revision !== doc().revision}>
            <Icon name="grid" />Add session wall
          </button></footer>
      </form>
    </InlineForm>}</Show>
  </div>;
}
