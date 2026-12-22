import { createEffect, on, onCleanup } from "solid-js";
import { view, setView, isConversationPage } from "../../app/state.ts";
import { draftKey, restoreDraft, MAX_PENDING_COMMANDS, type NamedSession, type RuntimeState, type SessionTarget } from "../../app/runtime-state.ts";
import { sessionKey } from "../../../../src/protocol.ts";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import type { ProjectRequest } from "../projects/client.ts";
import { linkIssueSession, type IssueLaunch } from "../projects/issue-launch.ts";
import { sessionToolsView } from "../session-tools/controller.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { RequestFailure } from "../../shared/request.ts";

interface PendingIssue {
  target: IssueLaunch;
  request: ProjectRequest;
  text: string | undefined;
  confirmed?: boolean;
  dispatch: boolean;
}

interface Context {
  state: RuntimeState;
  issueAgent: ApplicationActions["issueAgent"];
  release(target: SessionTarget): (() => void) | undefined;
  closeSidebar(): void;
  showDraft(text: string): void;
  markUnread(target: SessionTarget): void;
  projectAlias(machineId: string, cwd: string): string | undefined;
  renderSessions(): void;
  persist(): void;
  selectSession(id: string): void;
  notify(message: string): void;
}

export class SessionCreations {
  private readonly attempts = new Map<string, { restore?: () => void; issue?: PendingIssue }>();
  constructor(private readonly context: Context) {
    const clear = () => this.attempts.clear();
    createEffect(on(() => view.signedIn, signedIn => { if (!signedIn) clear(); }));
    createEffect(on([() => view.inventoryRevision, () => view.auth.signingOut], () => {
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
    this.context.showDraft(attempt.issue?.text ?? this.context.state.drafts.get(this.draftKey(id))?.text ?? "");
    this.context.closeSidebar();
    this.context.renderSessions();
  }
  // Only for local drafts until the exact launch ID registers a real generation.
  private draftKey(id: string) { return draftKey({ id, generation: "pending-launch" }); }
  storeDraft(id: string, text: string) {
    const attempt = this.attempts.get(id);
    if (!attempt) return;
    // Do not let inventory rendering migrate an issue draft to an unverified registration.
    if (attempt.issue) { attempt.issue.text = text; return; }
    const key = this.draftKey(id);
    if (text) this.context.state.drafts.set(key, { text });
    else this.context.state.drafts.delete(key);
  }
  private expandProject(machineId: string, cwd: string) {
    const key = projectKey(machineId, cwd);
    if (!view.expandedProjects.includes(key)) setView("expandedProjects", keys => [...keys, key].slice(-1000));
  }
  begin(id: string, machineId: string, cwd: string, issue?: PendingIssue) {
    if (this.attempts.size >= MAX_PENDING_COMMANDS || this.attempts.has(id)) return false;
    this.attempts.set(id, { issue });
    if (issue) this.context.issueAgent.open(issue.target.issueId, id, "");
    else {
      setView("sidebarGroups", "sessions", true);
      this.expandProject(machineId, cwd);
    }
    setView("creations", rows => [{ id, machineId, cwd, projectAlias: this.context.projectAlias(machineId, cwd) }, ...rows]);
    this.select(id);
    queueMicrotask(() => {
      if (view.activeCreation === id && view.sidebarExpanded) {
        document.querySelector(`#session-list [data-creating-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
    return true;
  }
  confirm(id: string, cwd: string) {
    const issue = this.attempts.get(id)?.issue;
    if (!issue) { this.confirmDirectory(id, cwd); return; }
    issue.confirmed = true;
    this.reconcile();
  }
  private confirmDirectory(id: string, cwd: string) {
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
  private prepareIssue(issue: PendingIssue, session: NamedSession) {
    const { state, notify } = this.context;
    const { target } = issue;
    const { id, generation } = session;
    const matches = (candidate: NamedSession) => candidate.id === id && candidate.generation === generation &&
      candidate.connected && candidate.adapter === "extension" && sessionKey(candidate.machineId, "extension", candidate.nativeSessionId) === id &&
      projectKey(candidate.machineId, candidate.cwd) === projectKey(target.machineId, target.cwd);
    if (!matches(session)) return false;
    const text = issue.text ?? (issue.dispatch ? "" : target.draft);
    if (text && state.selection?.id !== id && !restoreDraft(state.drafts, session)) {
      state.drafts.set(draftKey(session), { text });
      this.context.persist();
      if (!this.current(id)) this.context.renderSessions();
    }
    const epoch = state.epoch;
    const active = () => state.authenticated && !state.signingOut && state.epoch === epoch;
    const agent = view.issueAgent?.id === id ? view.issueAgent : null;
    void linkIssueSession(target, id, issue.request, () => active() && state.sessions.some(matches), issue.dispatch).then(project => {
      if (!active() || !agent || agent !== view.issueAgent) return;
      if (!project || !state.sessions.some(matches)) throw new RequestFailure("cancelled");
      this.context.issueAgent.linked(target, project, issue.dispatch);
    }).catch(() => {
      if (agent && agent === view.issueAgent) this.context.issueAgent.close();
      if (active()) notify("Session started, but the issue link could not be confirmed. Check linked sessions on the issue.");
    });
    return true;
  }
  private reconcile() {
    if (!view.signedIn || this.context.state.signingOut) return;
    for (const [id, attempt] of this.attempts) {
      if (attempt.issue && !attempt.issue.confirmed) continue;
      const session = this.context.state.sessions.find(s => s.id === id && s.connected);
      if (!session) continue;
      const selected = this.current(id);
      if (attempt.issue && !this.prepareIssue(attempt.issue, session)) {
        this.remove(id);
        if (view.issueAgent?.id === id) this.context.issueAgent.close();
        else if (selected) attempt.restore?.();
        this.context.notify("The session registered outside this project. No issue draft or link was added.");
        continue;
      }
      if (selected) {
        this.confirmDirectory(id, session.cwd);
        if (view.issueAgent?.id === id) this.context.issueAgent.registered(session);
        else this.context.selectSession(id);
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
    const embedded = view.issueAgent?.id === id;
    this.remove(id);
    if (embedded) this.context.issueAgent.close();
    else if (selected) attempt.restore?.();
    else if (attempt.issue && view.signedIn && !this.context.state.signingOut) this.context.notify(message);
    return selected;
  }
}
