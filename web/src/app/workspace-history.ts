import { batch, createEffect, createSignal, onCleanup } from "solid-js";
import { projectKey } from "../../../src/protocol/favorites.ts";
import { isWorkspacePath } from "../../../src/shared/workspace-path.ts";
import type { ConnectionsController } from "../features/connections/controller.ts";
import type { SavedPageState } from "./page-state-storage.ts";
import type { RuntimeState, Selection } from "./runtime-state.ts";
import { setView, view } from "./state.ts";

// Two mixed 24-bit words keep links stable across renames, restarts and inventory order.
function shortId(key: string) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ a >>> 16, 2246822507) ^ Math.imul(b ^ b >>> 13, 3266489909);
  b = Math.imul(b ^ b >>> 16, 2246822507) ^ Math.imul(a ^ a >>> 13, 3266489909);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const word = (n: number) => alphabet[n >>> 18 & 63] + alphabet[n >>> 12 & 63] + alphabet[n >>> 6 & 63] + alphabet[n & 63];
  return word(a) + word(b);
}

function resolveId(keys: Iterable<string>, token: string) {
  let match: string | undefined;
  for (const key of keys) {
    if (shortId(key) !== token) continue;
    if (match !== undefined && key !== match) return;
    match = key;
  }
  return match;
}

function workspacePath(target: Pick<SavedPageState, "page" | "projectId" | "selectedMachine" | "selectedAccount">, sessionId?: string) {
  switch (target.page) {
    case "sessions": return sessionId ? `/s/${shortId(sessionId)}` : "/";
    case "project": return target.projectId ? `/p/${shortId(target.projectId)}` : "/";
    case "machines": return target.selectedMachine ? `/m/${shortId(target.selectedMachine)}` : "/m";
    case "connections": return target.selectedAccount ? `/c/${shortId(target.selectedAccount)}` : "/c";
    case "settings": return "/settings";
  }
}

export interface WorkspaceNavigation {
  state: RuntimeState;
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
    return workspacePath(view, view.selectedId);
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
    const [, kind, token] = location.pathname.split("/");
    setPendingAccount("");
    setView("sidebarPreview", false);
    nav.setSidebar(false);
    if (kind === "settings") return nav.setPage("settings", false);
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
        setView({ projectId: id, projectIssueId: undefined });
        if (state.page === "project") nav.renderSessions();
        nav.setPage("project", false);
        return;
      }
    }
    if (kind === "s") {
      const id = resolveId(state.sessions.map(s => s.id), token);
      const session = id && state.sessions.find(s => s.id === id);
      if (session) {
        nav.selectSession(session.id, initial ? session : undefined);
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
    batch(() => open());
    replace();
    persist();
  }
  window.addEventListener("popstate", pop);
  onCleanup(() => window.removeEventListener("popstate", pop));
  return {
    matches: (saved: SavedPageState) => location.pathname === workspacePath(saved, saved.selection?.id),
    open: () => batch(() => open(true)), replace,
  };
}
