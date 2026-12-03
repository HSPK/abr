import { batch, createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import type { SpaceDoc, SpaceOp } from "../../../../src/protocol/space-protocol.ts";
import { applySpaceOps, createSpace, listSpaces, readSpace } from "./api.ts";
import { focusTarget, readLocal, writeLocal } from "./local.ts";
import { view } from "../../app/state.ts";

type Summary = Pick<SpaceDoc, "id" | "title" | "revision">;
const message = (e: unknown) => e instanceof Error ? e.message : "The request failed.";
export function spaceDocuments(scope: () => string) {
  const [list, setList] = createSignal<Summary[]>([]);
  const [doc, setDoc] = createSignal<SpaceDoc>();
  const [loading, setLoading] = createSignal(true);
  const [writing, setWriting] = createSignal(false);
  const [error, setError] = createSignal("");
  let epoch = 0, alive = true, opening = false, queued = false, reading: Promise<boolean> | undefined, lastRead = 0;
  const current = (v: number) => alive && v === epoch;
  function drain() {
    if (queued && !opening && !writing() && !reading && !document.hidden && alive) void refresh(false);
  }
  function accept(d: SpaceDoc) {
    if (doc()?.id === d.id && doc()!.revision > d.revision) return;
    batch(() => {
      if (doc()?.id !== d.id || doc()!.revision !== d.revision) setDoc(d);
      setList(prev => [{ id: d.id, title: d.title, revision: d.revision }, ...prev.filter(s => s.id !== d.id)]
        .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id)));
      writeLocal(scope(), "active", d.id);
    });
  }
  async function open(id: string) {
    if (writing()) return false;
    const v = ++epoch; opening = true; setLoading(true); setError("");
    try { const d = await readSpace(id); if (!current(v)) return false; accept(d); return true; }
    catch (e) { if (current(v)) setError(message(e)); return false; }
    finally { if (current(v)) { opening = false; setLoading(false); drain(); } }
  }
  function refresh(force = true): Promise<boolean> {
    if (!alive || opening || writing() || document.hidden || !view.signedIn || view.page !== "spaces" || !force && loading()) return Promise.resolve(false);
    if (reading) return reading;
    queued = false; lastRead = Date.now();
    const request = readCurrent(force).finally(() => { if (reading === request) { reading = undefined; drain(); } });
    reading = request;
    return request;
  }
  async function readCurrent(force: boolean) {
    const v = epoch;
    try {
      const entries = await listSpaces();
      if (!current(v)) return false;
      setList(entries);
      const active = doc()?.id, target = focusTarget().space;
      const choice = active ?? (target || readLocal(scope(), "active"));
      const item = entries.find(s => s.id === choice) ?? (!active && !target ? entries[0] : undefined);
      if (!item && (active || target)) { setError("This space is unavailable. Choose a different space or refresh."); return false; }
      if (item && (force || doc()?.id !== item.id || doc()?.revision !== item.revision)) {
        const d = await readSpace(item.id);
        if (!current(v) || writing()) return false;
        accept(d);
      }
      if (force) setError("");
      return true;
    } catch (e) { if (current(v)) setError(message(e)); return false; }
    finally { if (current(v)) setLoading(false); }
  }
  async function create(title: string, requestId: string) {
    if (writing() || opening) return false;
    const v = ++epoch; setWriting(true); setError("");
    try { const d = await createSpace(title, requestId); if (!current(v)) return false; accept(d); return true; }
    catch (e) { if (current(v)) setError(message(e)); return false; }
    finally { if (current(v)) { setWriting(false); setLoading(false); drain(); } }
  }
  async function commit(operations: SpaceOp[], revision = doc()?.revision) {
    const d = doc();
    if (writing() || loading() || !d || revision === undefined) return false;
    if (!operations.length) return true;
    if (operations.length > 64) { setError("A change can include up to 64 operations. Select fewer items."); return false; }
    if (d.revision !== revision) { setError("This space changed. Refresh and review before applying your edit."); return false; }
    const v = ++epoch; setWriting(true); setError("");
    try { const next = await applySpaceOps(d.id, revision, operations); if (!current(v)) return false; accept(next); return true; }
    catch (e) { if (current(v)) setError(message(e)); return false; }
    finally { if (current(v)) { setWriting(false); drain(); } }
  }
  onMount(() => {
    const manual = () => { void refresh(); };
    const visible = () => { if (!document.hidden) void refresh(!doc()); };
    const changed = () => { queued = true; drain(); };
    void refresh();
    const timer = setInterval(() => {
      if (Date.now() - lastRead >= (view.connection.connected ? 30000 : 5000)) visible();
    }, 5000);
    document.addEventListener("visibilitychange", visible);
    document.addEventListener("abr:spaces-refresh", manual);
    document.addEventListener("abr:spaces-changed", changed);
    onCleanup(() => { alive = false; ++epoch; clearInterval(timer); document.removeEventListener("visibilitychange", visible);
      document.removeEventListener("abr:spaces-changed", changed);
      document.removeEventListener("abr:spaces-refresh", manual); });
  });
  createEffect(on(() => view.connection.connected, connected => { if (connected) void refresh(false); }, { defer: true }));
  return { doc, list, loading, writing, error, setError, open, create, refresh, commit };
}
