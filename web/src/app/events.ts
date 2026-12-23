import { SESSION_PAGE_SIZE } from "../domain/model.ts";
import { issueAgentOpen, pendingIssueWindow, view, setView } from "./state.ts";
import { projectKey } from "../../../src/protocol/favorites.ts";
import { focusNavigationTrigger } from "./sidebar-preview.ts";
import { bindSidebarGesture } from "./sidebar-gesture.ts";
import type { RuntimeState, ComposerCommand } from "./runtime-state.ts";
import type { UIElements } from "../shared/dom.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import type { ApplicationActions } from "./contracts.ts";
import type { BrowserConnection, SyncChange } from "../shared/connection.ts";
import { isNetworkConstrained } from "../shared/network-profile.ts";
import { bindMenuInput } from "../shared/menu-pointer.ts";
interface EventContext {
  state: RuntimeState;
  ui: UIElements;
  input: InputComposer;
  layout: WorkspaceLayout;
  timeline: TimelineController;
  projectRequest: ApplicationActions["projectRequest"];
  browserConnection: BrowserConnection;
  mobile: MediaQueryList;
  controls: () => void;
  renderSessions: () => void;
  renderMachines: () => void;
  setMachineStatus: (status: string | undefined) => void;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  requestSync: (change?: SyncChange, delay?: number) => void;
  setSidebar: (open: boolean) => void;
  showSessions: () => void;
  sendCommand: (kind: ComposerCommand["kind"]) => Promise<void>;
  connection: (message: string) => void;
  onPresence: (visible: boolean) => void;
  restoreSession: () => Promise<void>;
  suspend: () => void;
  closeSettings: () => void;
}

export function bindEvents(context: EventContext) {
  const { state, ui, input, layout, timeline, browserConnection, mobile, controls, renderSessions, renderMachines, signIn, signOut, requestSync, setSidebar, showSessions, sendCommand, connection, restoreSession } = context;
  let themeRevision = 0;
  let activationFrame: number | null = null;
  let wasSuspended = document.visibilityState !== "visible";
  function suspend() {
    wasSuspended = true;
    if (activationFrame !== null) cancelAnimationFrame(activationFrame);
    activationFrame = null;
    timeline.prepareSelection();
    context.projectRequest.cancelPreparation();
    browserConnection.setActive(false);
    context.onPresence(false);
  }
  function activate() {
    if (document.visibilityState !== "visible" || activationFrame !== null) return;
    activationFrame = requestAnimationFrame(() => {
      activationFrame = null;
      if (document.visibilityState !== "visible") return;
      const returning = wasSuspended;
      wasSuspended = false;
      layout.updateViewport();
      context.onPresence(true);
      browserConnection.setActive(true);
      if (state.authenticated) {
        if (returning) {
          if (state.sessionAge !== "all") renderSessions();
          if (browserConnection.stopped) browserConnection.start();
          else browserConnection.recoverFromNetworkChange();
        } else { browserConnection.start(); browserConnection.probe(); }
        requestSync({ sessions: true, events: true, commands: true }, 0);
      }
    });
  }
  browserConnection.setActive(document.visibilityState === "visible");
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" ? activate() : suspend());
  window.addEventListener("focus", activate);
  function updateFilters() { state.visibleSessions = SESSION_PAGE_SIZE; renderSessions(); }
  ui["auth-form"].addEventListener("submit", (event) => {
    event.preventDefault();
    void signIn();
  });
  ui.disconnect.addEventListener("click", () => void signOut());
  ui["signout-retry"].addEventListener("click", () => void signOut());
  function reconnectNow() {
    if (!state.authenticated) return;
    if (browserConnection.stopped) browserConnection.start();
    else browserConnection.recoverFromNetworkChange();
    requestSync({ sessions: true, events: true, commands: true }, 0);
  }
  ui["connection-status"].addEventListener("click", reconnectNow);
  for (const id of ["history-source-retry", "history-status-retry"]) ui[id].addEventListener("click", () => {
    timeline.retrySource();
    requestSync({ events: true }, 0);
  });
  ui["session-search"].addEventListener("input", () => {
    const query = ui["session-search"].value;
    if (view.issueSidebar.active) setView("issueSidebar", { query, scroll: 0 });
    else { setView("sessionQuery", query); updateFilters(); }
  });
  document.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
        !state.authenticated || !state.viewVisible || state.signingOut) return;
    if (!(event.target instanceof Element) || isNetworkConstrained()) return;
    const trigger = event.target.closest(".project-open");
    const project = trigger?.closest<HTMLElement>(".project-group");
    if (project?.dataset.project && project.dataset.machineId && (view.page !== "project" || project.dataset.projectKey !== view.projectId)) {
      context.projectRequest.prepare({ machineId: project.dataset.machineId, cwd: project.dataset.project });
      if (event.pointerType === "mouse") trigger?.addEventListener("pointerleave", context.projectRequest.cancelPreparation, { once: true });
      return;
    }
    const issue = event.target.closest<HTMLElement>("#sidebar-issues [data-issue-key]");
    if (issue) {
      const assigned = issue.dataset.assigned;
      const expanded = issueAgentOpen() ? view.issueAgent?.maximized : pendingIssueWindow()?.target.maximized;
      if (!expanded || !assigned) return;
      const key = issue.closest<HTMLElement>(".project-group")?.dataset.projectKey;
      const cancel = timeline.prepareSelection(state.sessions.find(row => row.id === assigned && projectKey(row.machineId, row.cwd) === key));
      if (cancel && event.pointerType === "mouse") {
        const press = new AbortController();
        const end = () => press.abort();
        issue.addEventListener("pointerleave", () => { end(); cancel(); }, { signal: press.signal });
        issue.addEventListener("pointerup", end, { signal: press.signal });
        issue.addEventListener("pointercancel", end, { signal: press.signal });
      }
      return;
    }
    const card = event.target.closest<HTMLElement>(".session-card[data-session-id]");
    if (!card) return;
    const { sessionId, generation } = card.dataset;
    timeline.prepareSelection(state.sessions.find(session => session.id === sessionId && session.generation === generation));
  });
  document.addEventListener("pointercancel", () => {
    timeline.prepareSelection();
    context.projectRequest.cancelPreparation();
  });
  const setSessionFilter: ApplicationActions["setSessionFilter"] = (kind, value) => {
    if (kind === "reset") return clearFilters();
    if (kind === "starred") {
      state.starredOnly = !state.starredOnly;
      updateFilters();
      return;
    }
    if (kind === "status") {
      if (value !== "all" && value !== "working" && value !== "attention" && value !== "offline") return;
      state.status = value;
      updateFilters();
      layout.setFilters(false);
      return;
    }
    if (kind === "sort" || kind === "age") {
      if (kind === "sort" && (value === "manual" || value === "updated")) state.sessionSort = value;
      else if (kind === "age" && (value === "all" || value === "recent" || value === "older")) state.sessionAge = value;
      else throw new Error("Invalid session list option");
      updateFilters();
      return;
    }
    const key = kind === "machine" ? "machineFilter" : "tagFilter", next = value ?? (kind === "machine" ? "all" : "");
    if (state[key] === next) return;
    state[key] = next; updateFilters();
  };
  function clearFilters(machine = "all") {
    setView("sessionQuery", ""); state.machineFilter = machine; state.tagFilter = "";
    state.status = "all";
    state.starredOnly = false; state.sessionAge = "all"; updateFilters();
  }
  for (const [name, clear] of Object.entries({
    status: () => { state.status = "all"; },
    machine: () => { state.machineFilter = "all"; },
    tag: () => { state.tagFilter = ""; },
    starred: () => { state.starredOnly = false; },
    age: () => { state.sessionAge = "all"; },
  })) {
    ui[`clear-${name}-filter`].addEventListener("click", () => {
      clear();
      updateFilters();
      ui["filter-toggle"].focus({ preventScroll: true });
    });
  }
  ui["more-sessions"].addEventListener("click", () => { state.visibleSessions += SESSION_PAGE_SIZE; renderSessions(); });
  ui["more-machines"].addEventListener("click", () => { state.visibleMachines += SESSION_PAGE_SIZE; renderMachines(); });
  function updateMachineFilters() {
    context.setMachineStatus(view.machine.status);
  }
  ui["machine-search"].addEventListener("input", updateMachineFilters);
  ui["clear-machine-search"].addEventListener("click", () => {
    ui["machine-search"].value = "";
    context.setMachineStatus("all");
    ui["machine-search"].focus({ preventScroll: true });
  });
  const hoverFine = window.matchMedia("(hover: hover) and (pointer: fine)");
  let lastPointerType = "";
  ui["workspace-tabs"].addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    const headings = [...ui["workspace-tabs"].querySelectorAll<HTMLElement>(".group-toggle")];
    const index = headings.findIndex(item => item === event.target);
    if (index < 0) return;
    const next = event.key === "ArrowDown" ? (index + 1) % headings.length : event.key === "ArrowUp" ? (index + headings.length - 1) % headings.length
      : event.key === "Home" ? 0 : headings.length - 1;
    event.preventDefault();
    headings[next].focus();
  });
  ui["message-form"].addEventListener("submit", (event) => {
    event.preventDefault();
    if (!state.canSend) { input.update(); return; }
    // Send disappears as soon as submission starts. Keep focus in the active editor.
    ui.message.focus({ preventScroll: true });
    void sendCommand("prompt");
  });
  ui.message.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !input.composing && event.keyCode !== 229) {
      event.preventDefault();
      if (!event.repeat && state.canSend) ui["message-form"].requestSubmit();
    }
  });
  ui.interrupt.addEventListener("click", () => {
    if (!ui.interrupt.hidden && !ui.interrupt.disabled) void sendCommand("interrupt");
  });
  ui.app.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest(".header-connection-dot")) { reconnectNow(); return; }
    if (mobile.matches && state.sidebarOpen && !event.target.closest("#session-panel,.mobile-nav-toggle")) setSidebar(false);
  });
  mobile.addEventListener("change", () => setSidebar(state.sidebarOpen));
  bindSidebarGesture(ui, setSidebar);
  bindMenuInput();
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && !view.sidebar && !view.sidebarPreview && state.page === "settings" && !Object.values(view.dialogs).some(Boolean)) {
      if (event.composedPath().some(node => node instanceof Element && node.hasAttribute("data-kb-top-layer"))) return;
      event.preventDefault(); context.closeSettings(); return;
    }
    if (event.key === "Escape" && state.sidebarOpen && mobile.matches) {
      if (event.target instanceof Element && event.target.closest(".modal")) return;
      if (event.target instanceof HTMLInputElement && event.target.matches(".workspace-navigation .search-field input")) {
        if (event.target.value) return;
        event.preventDefault();
        event.target.closest(".navigation-group")?.querySelector<HTMLButtonElement>(".group-toggle")?.focus();
        return;
      }
      setSidebar(false);
      focusNavigationTrigger(ui);
    }
    if (event.key === "Tab" && state.sidebarOpen && mobile.matches) {
      const candidates = [...ui["session-panel"].querySelectorAll<HTMLElement>("button,input,select,summary")];
      const focusable = (element: HTMLElement) => !element.closest("[inert]") && !element.matches(":disabled") && element.getClientRects().length > 0;
      const boundary = event.shiftKey ? candidates.find(focusable) : candidates.findLast(focusable);
      if (boundary === document.activeElement) {
        event.preventDefault();
        const target = event.shiftKey ? candidates.findLast(focusable) : candidates.find(focusable);
        target?.focus();
      }
    }
    if (event.key === "/" && state.authenticated && !Object.values(view.dialogs).some(Boolean) &&
        event.target instanceof Element && !event.target.closest("input,textarea,select,[contenteditable]")) {
      event.preventDefault();
      showSessions();
      ui["session-search"].focus();
    }
  });
  function renderTheme() {
    const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    setView("theme", dark ? "dark" : "light");
    const canvas = getComputedStyle(document.documentElement).backgroundColor;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", canvas);
    const touchIcon = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
    if (touchIcon) {
      touchIcon.sizes.value = dark ? "180x180" : "512x512";
      touchIcon.href = dark ? "/assets/abr-app-180.png?dark" : "/assets/abr-app-512.png";
    }
  }
  function applyTheme(theme?: "light" | "dark") {
    const root = document.documentElement;
    const revision = ++themeRevision;
    root.classList.add("theme-changing");
    if (theme) root.dataset.theme = theme;
    renderTheme();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (revision === themeRevision) root.classList.remove("theme-changing");
    }));
  }
  ui["theme-toggle"].addEventListener("click", () => {
    const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    applyTheme(dark ? "light" : "dark");
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme());
  window.addEventListener("offline", () => {
    if (!state.authenticated) return;
    browserConnection.stop();
    state.online = false; connection("Offline");
    controls();
  });
  window.addEventListener("online", () => {
    if (state.authenticated) reconnectNow();
    else { clearTimeout(state.restoreTimer); void restoreSession(); }
  });
  window.addEventListener("pagehide", () => { suspend(); context.suspend(); });
  window.addEventListener("pageshow", (event) => { activate(); if (event.persisted) void restoreSession(); });

  const copyRevealSelector = ".markdown-table, .math-formula.math-display";
  let revealedCopyTarget: HTMLElement | null = null;
  function clearRevealedCopy(keep: HTMLElement | null = null, blurFocus = false) {
    if (revealedCopyTarget && revealedCopyTarget !== keep) {
      revealedCopyTarget.removeAttribute("data-copy-revealed");
      revealedCopyTarget = null;
    }
    if (blurFocus && document.activeElement instanceof HTMLElement) {
      const focused = document.activeElement.closest<HTMLElement>(copyRevealSelector);
      if (focused && focused !== keep) document.activeElement.blur();
    }
  }
  document.addEventListener("pointerdown", event => {
    lastPointerType = event.pointerType;
    if (event.pointerType !== "touch" && hoverFine.matches) return;
    const node = event.target instanceof Element ? event.target : null;
    if (node?.closest(".context-menu")) return;
    const target = node?.closest<HTMLElement>(copyRevealSelector) ?? null;
    clearRevealedCopy(target, true);
  }, true);
  document.addEventListener("click", event => {
    if (lastPointerType !== "touch" && hoverFine.matches) { clearRevealedCopy(); return; }
    const element = event.target instanceof Element ? event.target : null;
    const target = element?.closest<HTMLElement>(copyRevealSelector) ?? null;
    clearRevealedCopy(target, true);
    if (!target || !target.isConnected) return;
    target.setAttribute("data-copy-revealed", "true");
    revealedCopyTarget = target;
  }, true);

  return { clearFilters, setSessionFilter, renderTheme };
}
