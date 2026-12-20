import { createEffect, on, onCleanup } from "solid-js";
import { view, setView, isConversationPage } from "../../app/state.ts";
import { draftKey, MAX_PENDING_COMMANDS, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { sessionToolsView } from "../session-tools/controller.ts";

interface Context {
  state: RuntimeState;
  release(target: SessionTarget): (() => void) | undefined;
  closeSidebar(): void;
  showDraft(text: string): void;
  markUnread(target: SessionTarget): void;
  projectAlias(machineId: string, cwd: string): string | undefined;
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
  private expandProject(machineId: string, cwd: string) {
    const key = projectKey(machineId, cwd);
    if (!view.expandedProjects.includes(key)) setView("expandedProjects", keys => [...keys, key].slice(-1000));
  }
  begin(id: string, machineId: string, cwd: string) {
    if (this.attempts.size >= MAX_PENDING_COMMANDS || this.attempts.has(id)) return false;
    this.attempts.set(id, {});
    setView("sidebarGroups", "sessions", true);
    this.expandProject(machineId, cwd);
    setView("creations", rows => [{ id, machineId, cwd, projectAlias: this.context.projectAlias(machineId, cwd) }, ...rows]);
    this.select(id);
    queueMicrotask(() => {
      if (view.activeCreation === id && view.sidebarExpanded) {
        document.querySelector(`#session-list [data-creating-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
    return true;
  }
  confirmDirectory(id: string, cwd: string) {
    const row = view.creations.find(item => item.id === id);
    if (!row || projectKey(row.machineId, row.cwd) === projectKey(row.machineId, cwd)) return;
    if (this.current(id)) this.expandProject(row.machineId, cwd);
    setView("creations", item => item.id === id, { cwd, projectAlias: this.context.projectAlias(row.machineId, cwd) });
  }
  private remove(id: string) {
    this.attempts.delete(id);
    setView("creations", rows => rows.filter(row => row.id !== id));
    if (view.activeCreation === id) setView("activeCreation", "");
  }
  private current(id: string) {
    return view.signedIn && isConversationPage(view.page) && view.activeCreation === id && !this.context.state.selection;
  }
  private reconcile() {
    for (const id of this.attempts.keys()) {
      const session = this.context.state.sessions.find(s => s.id === id && s.connected);
      if (!session) continue;
      const selected = this.current(id);
      if (selected) {
        this.confirmDirectory(id, session.cwd);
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
    return selected;
  }
}
