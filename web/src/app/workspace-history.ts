import { batch, createEffect, createSignal, onCleanup } from "solid-js";
import { projectKey } from "../../../src/protocol/favorites.ts";
import { isWorkspacePath } from "../../../src/shared/workspace-path.ts";
import { resolveId, shortId } from "../shared/short-id.ts";
import { sessionToolsView, type SessionToolsController } from "../features/session-tools/controller.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import { timelineScroll } from "../features/timeline/scroll-state.ts";
import type { ConnectionsController } from "../features/connections/controller.ts";
import type { SavedPageState } from "./page-state-storage.ts";
import type { RuntimeState, Selection } from "./runtime-state.ts";
import { allowHistoryChange, setView, view } from "./state.ts";

function workspacePath(target: Pick<SavedPageState, "page" | "projectId" | "selectedMachine" | "selectedAccount">, sessionId?: string) {
  switch (target.page) {
    case "sessions": return sessionId ? `/s/${shortId(sessionId)}` : "/";
    case "project": return target.projectId ? `/p/${shortId(target.projectId)}` : "/";
    case "machines": return target.selectedMachine ? `/m/${shortId(target.selectedMachine)}` : "/m";
    case "connections": return target.selectedAccount ? `/c/${shortId(target.selectedAccount)}` : "/c";
    case "settings": return "/settings";
    case "inbox": return "/inbox";
  }
}

export interface WorkspaceNavigation {
  state: RuntimeState;
  timeline: TimelineController;
  sessionTools: SessionToolsController;
  connections: ConnectionsController;
  selectSession(id: string, restored?: Selection): void;
  closeSelection(target: Selection): void;
  setPage(page: RuntimeState["page"], focus?: boolean): void;
  setSidebar(open: boolean): void;
  renderSessions(): void;
  notify(message: string): void;
}

export function bindWorkspaceHistory(nav: WorkspaceNavigation, persist: () => void) {
  const { state } = nav;
  const [pendingAccount, setPendingAccount] = createSignal("");
  function path() {
    if (view.page === "connections" && !view.selectedAccount && pendingAccount()) return `/c/${pendingAccount()}`;
    const base = workspacePath(view, view.selectedId);
    if (view.page === "inbox") return base + (view.inboxArchived ? "/archive" : "") + (view.inboxItem ? `/${view.inboxItem}` : "");
    if (view.page === "project") return base + view.projectRoute;
    if (view.page === "sessions" && view.selectedId) {
      const agent = view.sessionPanel === "agents" && sessionToolsView.selectedAgent;
      if (agent) {
        const key = agent.id || agent.toolCallId || agent.key;
        const token = agent.token || (key && shortId(key, 4));
        if (token) return `${base}/a/${token}`;
      }
      if (timelineScroll.linkedSequence) return `${base}/${timelineScroll.linkedSequence}`;
    }
    return base;
  }
  function replace() {
    const next = path();
    if (location.pathname !== next) history.replaceState(null, "", next);
  }
  function unavailable() {
    nav.notify("This link is no longer available. Choose another item.");
    nav.setSidebar(true);
  }
  function open(initial = false) {
    const [, kind, token, resource, item] = location.pathname.split("/");
    setPendingAccount("");
    setView("sidebarPreview", false);
    nav.setSidebar(false);
    if (kind === "settings") return nav.setPage("settings", false);
    if (kind === "inbox") {
      setView({ inboxArchived: token === "archive", inboxItem: Number(token === "archive" ? resource : token) || null });
      return nav.setPage("inbox", false);
    }
    if (kind === "c") {
      setView("selectedAccount", null);
      setPendingAccount(token ?? "");
      nav.setPage("connections", false);
      return;
    }
    if (kind === "m") {
      const id = token && resolveId(state.inventory.machineById.keys(), token);
      setView("selectedMachine", id || null);
      nav.setPage("machines", false);
      if (token && !id) unavailable();
      return;
    }
    if (kind === "p") {
      const id = resolveId(new Set(state.sessions.map(s => projectKey(s.machineId, s.cwd))), token);
      if (id) {
        setView({ projectId: id, projectRoute: location.pathname.slice(`/p/${token}`.length) });
        if (state.page === "project") nav.renderSessions();
        nav.setPage("project", false);
        return;
      }
    }
    if (kind === "s") {
      const id = resolveId(state.sessions.map(s => s.id), token);
      const session = id && state.sessions.find(s => s.id === id);
      if (session) {
        const { timeline, sessionTools } = nav;
        nav.selectSession(session.id, initial ? session : undefined);
        if (resource === "a") {
          sessionTools.openAgent({ token: item });
          return;
        }
        const leavingAgent = Boolean(sessionToolsView.selectedAgent);
        sessionTools.selectAgent(null);
        if ((resource || leavingAgent) && sessionToolsView.singlePanel && view.sessionPanel) sessionTools.setPanel("");
        if (resource && session.capabilities.read) void timeline.jump(Number(resource));
        else if (timelineScroll.linkedSequence) timeline.showOutgoing();
        else if (resource) unavailable();
        return;
      }
    }
    if (state.selection) nav.closeSelection(state.selection);
    setView("activeCreation", "");
    nav.setPage("sessions", false);
    nav.renderSessions();
    if (kind) unavailable();
    else nav.setSidebar(true);
  }

  // Account inventory is fetched only after the Connections view mounts.
  createEffect(() => {
    const token = pendingAccount();
    if (!token) return;
    if (view.page !== "connections" || view.selectedAccount) { setPendingAccount(""); return; }
    const panel = nav.connections;
    if (panel.view.loading || !panel.view.accounts) return;
    const id = resolveId(panel.accountIds(), token);
    batch(() => {
      setPendingAccount("");
      setView("selectedAccount", id ?? null);
      if (!id) unavailable();
      replace();
      persist();
    });
  });

  createEffect(() => {
    if (!view.signedIn) return;
    const next = path();
    // A single click can change both the page and the selection.
    queueMicrotask(() => {
      if (!view.signedIn || next !== path() || next === location.pathname) return;
      history.pushState(null, "", next);
      persist();
    });
  });
  function pop() {
    if (!view.signedIn || !isWorkspacePath(location.pathname) || location.pathname === path()) return;
    if (!allowHistoryChange()) { history.pushState(null, "", path()); return; }
    batch(() => open());
    replace();
    persist();
  }
  window.addEventListener("popstate", pop);
  onCleanup(() => window.removeEventListener("popstate", pop));
  return {
    matches: (saved: SavedPageState) => {
      const base = workspacePath(saved, saved.selection?.id);
      return location.pathname === base || location.pathname.startsWith(`${base}/`);
    },
    open: () => batch(() => open(true)), replace,
  };
}
