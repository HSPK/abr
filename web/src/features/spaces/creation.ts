import { createSignal } from "solid-js";
import type { SpaceDoc, SpaceNode } from "../../../../src/protocol/space-protocol.ts";
import { movingIds, place } from "./geometry.ts";
import { kindLabel, newNode, type CanvasControls, type Commit, type CreateSite, type LiveSession, type NodeKind } from "./types.ts";

type ItemRevision = { space: string; id: string; revision: number };
export function itemCreation(ctx: {
  doc(): SpaceDoc; frame(): string; canvas(): CanvasControls | undefined; current(space: string): boolean;
  commit: Commit; select(id?: string): void; error(message: string): void; notice(message: string): void;
}) {
  const [last, setLast] = createSignal<ItemRevision>();
  const [editing, setEditing] = createSignal<ItemRevision>();
  const [pending, setPending] = createSignal<SpaceNode>();
  const canUndo = () => {
    const saved = last();
    return saved && ctx.current(saved.space) && ctx.doc().revision === saved.revision;
  };
  function position(kind: NodeKind, site?: CreateSite) {
    const doc = ctx.doc(), canvas = ctx.canvas();
    const node = newNode(kind, canvas?.center() ?? { x: 0, y: 0 });
    if (site) {
      Object.assign(node, site.point);
      if (site.frameId) node.frameId = site.frameId;
    } else {
      const parent = doc.nodes.find(n => n.id === ctx.frame());
      if (parent) {
        const family = movingIds(doc.nodes, [parent.id]);
        const spot = place(node, doc.nodes.filter(n => n.id !== parent.id && family.has(n.id)),
          { x: parent.x + 16, y: parent.y + 68, width: parent.width - 32, height: parent.height - 84 });
        if (spot) { Object.assign(node, spot); node.frameId = parent.id; }
      }
      if (!node.frameId) Object.assign(node, place(node, doc.nodes, canvas?.bounds()) ?? place(node, doc.nodes));
    }
    return node;
  }
  async function add(kind: NodeKind, site?: CreateSite, session?: LiveSession, placed?: SpaceNode) {
    if (kind === "session" && !session) return false;
    const doc = ctx.doc(), node = placed ? { ...placed } : position(kind, site);
    if (session) Object.assign(node, { title: session.title, sessionId: session.id, generation: session.generation });
    else node.title = `Untitled ${kindLabel[kind].toLowerCase()}`;
    setPending(node);
    try {
      if (!await ctx.commit([{ type: "add", node }], doc.revision) || !ctx.current(doc.id)) return false;
    } finally { setPending(undefined); }
    const saved = { id: node.id, space: doc.id, revision: doc.revision + 1 };
    ctx.select(node.id); setLast(saved);
    if (!site) ctx.canvas()?.reveal(node.id);
    else ctx.canvas()?.revealTitle(node.id);
    if (kind === "session") ctx.canvas()?.focusItem(node.id);
    else setEditing(saved);
    ctx.notice(`${kindLabel[kind]} ${session ? "pinned" : "created"}.`);
    return true;
  }
  function beginRename(id: string) {
    const doc = ctx.doc();
    if (editing() || !doc.nodes.some(n => n.id === id)) return;
    ctx.select(id);
    ctx.canvas()?.revealTitle(id);
    setEditing({ id, space: doc.id, revision: doc.revision });
  }
  async function rename(id: string, title: string) {
    const edit = editing();
    if (!edit || edit.id !== id || !ctx.current(edit.space)) return false;
    const doc = ctx.doc(), current = doc.nodes.find(n => n.id === id);
    if (current?.title === title) return true;
    if (!current || edit.revision !== doc.revision) {
      ctx.error("The space changed. Your title has not been applied. Copy it or press Escape and review the item."); return false;
    }
    if (!await ctx.commit([{ type: "update", id, patch: { title } }], edit.revision) || !ctx.current(edit.space)) return false;
    if (last() === edit) setLast({ ...edit, revision: edit.revision + 1 });
    return true;
  }
  async function undo() {
    const saved = last();
    if (!saved || !canUndo()) return;
    if (!await ctx.commit([{ type: "remove", id: saved.id }], saved.revision) || !ctx.current(saved.space)) return;
    setLast(undefined); setEditing(undefined); ctx.select(); ctx.notice("Creation undone."); ctx.canvas()?.focusItem();
  }
  return { add, position, beginRename, rename, undo, editing, pending, canUndo, endRename: () => setEditing(undefined),
    reset() { setLast(undefined); setEditing(undefined); setPending(undefined); } };
}
