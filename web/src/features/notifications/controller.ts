import type { RuntimeState } from "../../app/runtime-state.ts";
import { setView } from "../../app/state.ts";
import { reconcile } from "solid-js/store";
import { CompletionTracker } from "../../domain/completion-notifications.ts";
import type { BrowserPwa, NotificationTarget } from "../pwa/platform.ts";
import { validAnnotations } from "../../app/api.ts";
import { isRecord } from "../../shared/guards.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";

export class CompletionNotifications {
  readonly tracker = new CompletionTracker();
  private busy = new Set<string>();
  constructor(private readonly context: {
    state: RuntimeState; request: Request; pwa: BrowserPwa; notify(message: string): void;
    disconnect(message: string): void; persist(): void; refresh(): void; select(id: string): void;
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
  async toggle(id: string) {
    const { state, pwa, request } = this.context, epoch = state.epoch;
    if (!state.authenticated || this.busy.has(id) || !state.nativeSessions.some(session => session.id === id)) return;
    const previous = state.annotations[id] ?? { name: "", tags: [], revision: 0 };
    const enabled = !previous.notifyWhenFinish;
    const permission = enabled ? pwa.enableNotifications() : Promise.resolve(false);
    this.busy.add(id);
    try {
      const result = await request(`/api/sessions/${encodeURIComponent(id)}/annotations`, {
        method: "PUT", body: { ...previous, notifyWhenFinish: enabled },
      });
      if (epoch !== state.epoch) return;
      if (!isRecord(result) || !validAnnotations(result.annotations)) throw new RequestFailure("protocol");
      if (result.annotations.revision >= (state.annotations[id]?.revision ?? 0)) state.annotations = { ...state.annotations, [id]: result.annotations };
      const session = state.nativeSessions.find(session => session.id === id);
      if (session) this.tracker.watch(session, state.annotations[id]?.notifyWhenFinish === true);
      this.context.refresh();
      const allowed = await permission;
      if (epoch === state.epoch) this.context.notify(enabled ? allowed ? "Finish notifications enabled for this session."
        : "Finish notifications enabled in abr. Allow system notifications in Settings to receive desktop alerts." : "Finish notifications disabled.");
    } catch (error) {
      if (epoch !== state.epoch || error instanceof RequestFailure && error.kind === "cancelled") return;
      if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
      else this.context.notify(`Notification preference could not be saved. ${failureMessage(error)}`);
    } finally { if (epoch === state.epoch) this.busy.delete(id); }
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
  clear() { this.tracker.clear(); this.busy.clear(); }
}
