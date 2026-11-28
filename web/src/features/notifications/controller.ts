import type { RuntimeState } from "../../app/runtime-state.ts";
import { setView } from "../../app/state.ts";
import { reconcile } from "solid-js/store";
import { CompletionTracker } from "../../domain/completion-notifications.ts";
import type { BrowserPwa, NotificationTarget } from "../pwa/platform.ts";

export class CompletionNotifications {
  readonly tracker = new CompletionTracker();
  constructor(private readonly context: {
    state: RuntimeState; pwa: BrowserPwa; notify(message: string): void; persist(): void; select(id: string): void;
  }) {}
  observe() {
    const { state, pwa } = this.context;
    const notices = this.tracker.observe(state.nativeSessions, state.annotations);
    for (const notice of notices) {
      if (state.completionNotices.some(previous => previous.key === notice.key)) continue;
      state.completionNotices = [notice, ...state.completionNotices].slice(0, 100);
      const session = state.sessions.find(session => session.id === notice.sessionId);
      void pwa.show(notice, notice.key, session?.title || "Copilot session");
    }
    if (notices.length) this.context.persist();
    this.render();
  }
  render() {
    const { state } = this.context;
    setView("notifications", "completed", reconcile(state.completionNotices.map(notice => ({
      ...notice, title: state.sessions.find(session => session.id === notice.sessionId)?.title || "Session no longer available",
    })), { key: "key" }));
    setView("notifications", "unread", state.completionNotices.filter(notice => !notice.read).length);
  }
  open(target: NotificationTarget, key?: string): boolean {
    const { state } = this.context;
    if (!state.authenticated || state.authenticating) return false;
    const session = state.sessions.find(session => session.id === target.sessionId);
    if (!session) { this.context.notify("This notification's session is no longer available."); return true; }
    this.context.select(session.id);
    if (session.generation !== target.generation) this.context.notify("This session restarted since the notification.");
    state.completionNotices = state.completionNotices.map(notice =>
      key ? notice.key === key ? { ...notice, read: true } : notice : notice.sessionId === session.id ? { ...notice, read: true } : notice);
    this.render(); this.context.persist(); return true;
  }
  dismiss(key: string) {
    this.context.state.completionNotices = this.context.state.completionNotices.filter(notice => notice.key !== key);
    this.render(); this.context.persist();
  }
  clear() { this.tracker.clear(); }
}
