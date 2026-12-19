import { SESSION_PAGE_SIZE } from "../domain/model.ts";
import { view, setView, isConversationPage } from "./state.ts";
import { focusNavigationTrigger } from "./sidebar-preview.ts";
import { bindSidebarGesture } from "./sidebar-gesture.ts";
import type { RuntimeState, Page, ComposerCommand } from "./runtime-state.ts";
import type { UIElements } from "../shared/dom.ts";
import type { InputComposer } from "../features/composer/controller.ts";
import type { WorkspaceLayout } from "./workspace.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import type { BrowserConnection, SyncChange } from "../shared/connection.ts";
interface EventContext {
  state: RuntimeState;
  ui: UIElements;
  input: InputComposer;
  layout: WorkspaceLayout;
  timeline: TimelineController;
  browserConnection: BrowserConnection;
  mobile: MediaQueryList;
  controls: () => void;
  renderSessions: () => void;
  renderMachines: () => void;
  setMachineStatus: (status: string | undefined) => void;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  requestSync: (change?: SyncChange, delay?: number) => void;
  setPage: (page: Page, focus?: boolean) => void;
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
  const { state, ui, input, layout, timeline, browserConnection, mobile, controls, renderSessions, renderMachines, signIn, signOut, requestSync, setPage, setSidebar, showSessions, sendCommand, connection, restoreSession } = context;
  let themeRevision = 0;
  let activationFrame: number | null = null;
  let wasSuspended = document.visibilityState !== "visible";
  function suspend() {
    wasSuspended = true;
    if (activationFrame !== null) cancelAnimationFrame(activationFrame);
    activationFrame = null;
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
  window.addEventListener("hashchange", () => {
    if (state.authenticated && location.hash.startsWith("#space=")) setPage("spaces", false);
  });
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
  ui["session-search"].addEventListener("input", updateFilters);
  function setSessionFilter(kind: "machine" | "tag" | "sort" | "age", value: string | undefined) {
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
  }
  ui["starred-filter"].addEventListener("click", () => { state.starredOnly = !state.starredOnly; updateFilters(); });
  function clearFilters(machine = "all") {
    ui["session-search"].value = ""; state.machineFilter = machine; state.tagFilter = ""; state.status = "all"; state.starredOnly = false; state.sessionAge = "all"; updateFilters();
  }
  ui["reset-filters"].addEventListener("click", () => clearFilters());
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
  for (const button of ui["status-filters"].querySelectorAll("button")) button.addEventListener("click", () => {
    const status = (["all", "working", "attention", "offline"] as const).find(status => status === button.dataset.status);
    if (!status) throw new Error("Invalid session filter");
    state.status = status; updateFilters(); layout.setFilters(false);
  });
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
  const pageTabs = [...ui["workspace-tabs"].querySelectorAll<HTMLElement>("[data-page]")];
  const hoverFine = window.matchMedia("(hover: hover) and (pointer: fine)");
  let lastPointerType = "";
  function navigate(page: Page, focus = false, togglePreview = false) {
    if (isConversationPage(page) && mobile.matches) {
      setPage(page, false);
      setSidebar(true);
      ui["session-panel"].focus({ preventScroll: true });
    } else {
      setPage(page, focus);
      if (page === "machines") setView("machinePreview", !mobile.matches && togglePreview && !view.machinePinned && !view.machinePreview);
      if (isConversationPage(page)) {
        setView("sidebarPreview", togglePreview && state.sidebarCollapsed && !view.sidebarPreview);
        setSidebar(false);
      }
    }
    if (focus) {
      ui[`${page}-tab`].focus({ preventScroll: true });
      if (mobile.matches) ui[`${page}-tab`].scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
  for (const tab of pageTabs) tab.addEventListener("click", (event) => {
    const targetPage = pageFor(tab);
    if (isConversationPage(targetPage) && mobile.matches && state.page === targetPage && state.sidebarOpen) setSidebar(false);
    else navigate(targetPage, false, event.detail === 0 || lastPointerType === "touch" || lastPointerType === "pen" || !hoverFine.matches);
  });
  ui["workspace-tabs"].addEventListener("keydown", (event) => {
    if (!(event.target instanceof HTMLElement)) return;
    const index = pageTabs.indexOf(event.target);
    if (index < 0) return;
    const next = ["ArrowDown", "ArrowRight"].includes(event.key) ? (index + 1) % pageTabs.length : ["ArrowUp", "ArrowLeft"].includes(event.key) ? (index + pageTabs.length - 1) % pageTabs.length
      : event.key === "Home" ? 0 : event.key === "End" ? pageTabs.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    navigate(pageFor(pageTabs[next]), true);
  });
  ui["message-form"].addEventListener("submit", (event) => {
    event.preventDefault();
    if (state.canSend) void sendCommand("prompt");
    else input.update();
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
  ui["workspace-menu-toggle"].addEventListener("click", () => setPage("settings"));
  ui.app.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest(".header-connection-dot")) { reconnectNow(); return; }
    if (mobile.matches && state.sidebarOpen && !event.target.closest("#session-panel,#navigation-rail,.mobile-nav-toggle")) setSidebar(false);
  });
  mobile.addEventListener("change", () => setSidebar(state.sidebarOpen));
  bindSidebarGesture(ui, setSidebar);
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && state.page === "settings" && !Object.values(view.dialogs).some(Boolean)) {
      event.preventDefault(); context.closeSettings(); return;
    }
    if (event.key === "Escape" && state.sidebarOpen && mobile.matches) {
      setSidebar(false);
      focusNavigationTrigger(ui, state.page);
    }
    if (event.key === "Tab" && state.sidebarOpen && mobile.matches) {
      const containers = ui.app.classList.contains("mobile-merged-header") ? [ui["navigation-rail"], ui["session-panel"]] : [ui["session-panel"]];
      const focusable = containers.flatMap(container => [...container.querySelectorAll<HTMLElement>("button,input,select,summary")])
        .filter((element) => !("disabled" in element && element.disabled) && element.getClientRects().length);
      if (event.shiftKey && document.activeElement === focusable[0]) { event.preventDefault(); focusable.at(-1)?.focus(); }
      else if (!event.shiftKey && document.activeElement === focusable.at(-1)) { event.preventDefault(); focusable[0]?.focus(); }
    }
    if (event.key === "/" && state.authenticated && !Object.values(view.dialogs).some(Boolean) &&
        event.target instanceof Element && !event.target.closest("input,textarea,select,[contenteditable]")) {
      event.preventDefault();
      showSessions();
      ui["session-search"].focus({ preventScroll: true });
    }
  });
  function renderTheme() {
    const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    setView("theme", dark ? "dark" : "light");
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#171717" : "#ededed");
    document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.setAttribute("content", dark ? "black" : "default");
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

  function pageFor(element: HTMLElement): Page {
  const page = element.dataset.page;
  if (page === "sessions" || page === "focus" || page === "spaces" || page === "machines" || page === "connections") return page;
  throw new Error("Invalid navigation page");
}
