import { SESSION_PAGE_SIZE } from "../domain/model.ts";
import { view, setView, onDialogClose, openDialog, closeDialog } from "./state.ts";
import type { RuntimeState, NamedSession, Page, SessionTarget, ComposerCommand } from "./runtime-state.ts";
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
  safe: (value: unknown) => string;
  notice: (id: string, message?: string) => void;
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
  storeDraft: () => void;
  sendCommand: (kind: ComposerCommand["kind"], expected?: SessionTarget) => Promise<void>;
  confirmedTarget: () => NamedSession | null;
  connection: (message: string) => void;
  onPresence: (visible: boolean) => void;
  restoreSession: () => Promise<void>;
  suspend: () => void;
  closeSettings: () => void;
}

export function bindEvents(context: EventContext) {
  const { state, ui, input, layout, timeline, browserConnection, mobile, safe, notice, controls, renderSessions, renderMachines, signIn, signOut, requestSync, setPage, setSidebar, showSessions, storeDraft, sendCommand, confirmedTarget, connection, restoreSession } = context;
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
  for (const id of ["connection-status", "network-reconnect"]) ui[id].addEventListener("click", reconnectNow);
  ui["connection-status"].addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); reconnectNow(); }
  });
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
  ui["clear-filters"].addEventListener("click", () => clearFilters());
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
  function navigate(page: Page, focus = false) {
    if (page === "sessions" && mobile.matches) showSessions();
    else {
      setPage(page, focus);
      if (page === "machines") setView("machinePreview", false);
      if (page === "sessions") { setView("sidebarPreview", false); setSidebar(false); }
    }
    if (focus) {
      ui[`${page}-tab`].focus({ preventScroll: true });
      if (mobile.matches) ui[`${page}-tab`].scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
  for (const tab of pageTabs) tab.addEventListener("click", () => {
    if (tab.dataset.page === "sessions" && mobile.matches && state.page === "sessions" && state.sidebarOpen) setSidebar(false);
    else navigate(pageFor(tab));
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
  ui.message.addEventListener("input", () => { state.inputVersion++; notice("draft-notice"); storeDraft(); controls(); });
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
    const session = confirmedTarget();
    if (!session || ui.interrupt.disabled) return;
    state.confirmation = { id: session.id, generation: session.generation };
    setView("target", "interruptTarget", safe(`${session.title}\n${session.id}\nGeneration ${session.generation}`));
    openDialog("interrupt-dialog");
    controls();
  });
  function cancelInterrupt() { closeDialog("interrupt-dialog"); }
  onDialogClose("interrupt-dialog", () => { state.confirmation = null; });
  function confirmInterrupt() {
    if (!view.controls.canInterrupt || !state.confirmation) return;
    const expected = state.confirmation;
    closeDialog("interrupt-dialog");
    void sendCommand("interrupt", expected);
  }
  ui["workspace-menu-toggle"].addEventListener("click", () => setPage("settings"));
  ui.app.addEventListener("click", (event) => { if (mobile.matches && state.sidebarOpen && event.target instanceof Element && !event.target.closest("#session-panel,#navigation-rail")) setSidebar(false); });
  mobile.addEventListener("change", () => setSidebar(state.sidebarOpen));
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && state.page === "settings" && !Object.values(view.dialogs).some(Boolean)) {
      event.preventDefault(); context.closeSettings(); return;
    }
    if (event.key === "Escape" && state.sidebarOpen && mobile.matches) {
      setSidebar(false);
      ui["sessions-tab"].focus();
    }
    if (event.key === "Tab" && state.sidebarOpen && mobile.matches) {
      const focusable = [...ui["session-panel"].querySelectorAll<HTMLElement>("button,input,select,summary")].filter((element) => !("disabled" in element && element.disabled) && element.getClientRects().length);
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

  const hoverFine = window.matchMedia("(hover: hover) and (pointer: fine)");
  const copyRevealSelector = ".markdown-table, .math-formula.math-display";
  let revealedCopyTarget: HTMLElement | null = null;
  let lastPointerType = "";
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

  return { clearFilters, setSessionFilter, renderTheme, cancelInterrupt, confirmInterrupt };
}

  function pageFor(element: HTMLElement): Page {
  const page = element.dataset.page;
  if (page === "sessions" || page === "boards" || page === "machines" || page === "notifications" || page === "connections") return page;
  throw new Error("Invalid navigation page");
}
