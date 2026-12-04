import { createEffect, on, onCleanup } from "solid-js";
import { view, setView } from "../../app/state.ts";
import { draftKey, MAX_PENDING_COMMANDS, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { sessionToolsView } from "../session-tools/controller.ts";

interface Context {
  state: RuntimeState;
  release(target: SessionTarget): (() => void) | undefined;
  closeSidebar(): void;
  showDraft(text: string): void;
  markUnread(target: SessionTarget): void;
  renderSessions(): void;
  selectSession(id: string): void;
  notify(message: string): void;
}

export class SessionCreations {
  private readonly attempts = new Map<string, { restore?: () => void }>();
  constructor(private readonly context: Context) {
    const clear = () => this.attempts.clear();
    createEffect(on(() => view.signedIn, signedIn => { if (!signedIn) clear(); }));
    createEffect(on(() => view.inventoryRevision, () => {
      // Inventory publication is batched; finish selection after its renderer returns.
      if (this.attempts.size) queueMicrotask(() => this.reconcile());
    }));
    onCleanup(clear);
  }
  select(id: string) {
    const attempt = this.attempts.get(id);
    if (!attempt) return;
    const previous = this.context.state.selection;
    if (previous) attempt.restore = this.context.release(previous);
    if (sessionToolsView.singlePanel || sessionToolsView.collapsedConversation) setView("sessionPanel", "");
    setView("activeCreation", id);
    this.context.showDraft(this.context.state.drafts.get(this.draftKey(id))?.text ?? "");
    this.context.closeSidebar();
    this.context.renderSessions();
  }
  // Only for local drafts until the exact launch ID registers a real generation.
  private draftKey(id: string) { return draftKey({ id, generation: "pending-launch" }); }
  storeDraft(id: string, text: string) {
    if (!this.attempts.has(id)) return;
    const key = this.draftKey(id);
    if (text) this.context.state.drafts.set(key, { text });
    else this.context.state.drafts.delete(key);
  }
  begin(id: string, cwd: string) {
    if (this.attempts.size >= MAX_PENDING_COMMANDS || this.attempts.has(id)) return false;
    this.attempts.set(id, {});
    setView("creations", rows => [{ id, cwd }, ...rows]);
    this.select(id);
    document.querySelector("#session-panel .registry-scroll")?.scrollTo({ top: 0 });
    return true;
  }
  private remove(id: string) {
    this.attempts.delete(id);
    setView("creations", rows => rows.filter(row => row.id !== id));
    if (view.activeCreation === id) setView("activeCreation", "");
  }
  private current(id: string) {
    return view.signedIn && view.page === "sessions" && view.activeCreation === id && !this.context.state.selection;
  }
  private reconcile() {
    for (const id of this.attempts.keys()) {
      const session = this.context.state.sessions.find(s => s.id === id && s.connected);
      if (!session) continue;
      const selected = this.current(id);
      if (selected) {
        const key = projectKey(session.machineId, session.cwd);
        if (!view.expandedProjects.includes(key)) setView("expandedProjects", keys => [...keys, key].slice(-1000));
        this.context.selectSession(id);
      }
      this.remove(id);
      this.context.markUnread(session);
    }
  }
  fail(id: string, message: string) {
    this.reconcile();
    const attempt = this.attempts.get(id);
    if (!attempt) return false;
    const selected = this.current(id) && !Object.values(view.dialogs).some(Boolean);
    this.remove(id);
    if (selected) attempt.restore?.();
    if (!selected) this.context.notify(message);
    return selected;
  }
}
