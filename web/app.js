import { activityLabels, sourceLabels, sessionStatus, SessionInventory, filterMachines, readablePath, currentModelName, SESSION_PAGE_SIZE } from "./model.js";
import { createRenderer } from "./render.js";
import { BrowserConnection } from "./connection.js";
import { TimelineController } from "./timeline.js";
import { TerminalController } from "./terminal.js";
import { commandId, supportsSecureIds } from "./command-id.js";
import { WorkspaceLayout, keepDialogFocus } from "./workspace.js";
import { WorkspaceLifecycle } from "./lifecycle.js";
import { InputComposer, inputOptions, validInputCapabilities, slashName } from "./input.js";

const RETRY_MS = 2000;
const REQUEST_TIMEOUT_MS = 12000;
const MAX_COMMANDS = 100;
const machineContactTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const $ = (id) => document.getElementById(id);
const ui = Object.fromEntries([...document.querySelectorAll("[id]")].map((element) => [element.id, element]));
const mobile = matchMedia("(max-width: 820px)");
const state = {
  authenticated: false, restoring: true, authBusy: false, signingOut: false, epoch: 0, authenticating: false, online: false, sessions: [],
  connectionMessage: "Checking saved session", socketStatus: { state: "disconnected", latencyMs: null },
  selection: null, revision: 0, inputVersion: 0, drafts: new Map(), forceSessions: true, syncEvents: false, syncCommands: false,
  timer: null, syncPromise: null, syncController: null, manualRefresh: "",
  syncQueued: false, sending: false, controllers: new Set(), commands: new Map(),
  canSend: false,
  cards: new Map(), visibleSessions: SESSION_PAGE_SIZE, status: "all", inventory: new SessionInventory(),
  confirmation: null, sidebarOpen: false, page: "sessions", machineRows: new Map(), visibleMachines: SESSION_PAGE_SIZE,
  viewVisible: document.visibilityState === "visible",
};
let toastTimer;
let restoreTimer;
let inspectorCopyVersion = 0;
let inspectorCopyBinding = "";
const cardSignatures = new WeakMap();
const layout = new WorkspaceLayout(ui);
// API responses redact the server credential; browser requests use an HttpOnly session cookie.
const render = createRenderer(() => "", notify, {
  onToolOpen: (item, force) => timeline.openTool(item, force),
  onToolClose: () => timeline.closeTool(),
  onMessageRetry: (item) => timeline.loadMessage(item),
});
const { node, safe } = render;
const input = new InputComposer({
  ui, render,
  onChange: () => { state.inputVersion++; notice("draft-notice"); storeDraft(); controls(); },
  onResize: () => layout.resizeComposer(),
});
const timeline = new TimelineController({
  ui, request, render, notify, onChange: () => { controls(); renderSessionActivity(); },
  onHistoryReset: () => requestSync({ events: true }, 0),
  onError: (error, { handledLocally = false } = {}) => {
    if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
    else if (timeline.handleSourceError(error)) return;
    else if (!handledLocally) notice("action-error", error instanceof RequestFailure ? failureMessage(error) : "Conversation data could not be loaded. Retry the operation.");
  },
});
const terminal = new TerminalController({
  ui, request,
  describeError: (error) => {
    if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
    else if (error instanceof RequestFailure && error.status === 409) requestSync({ sessions: true });
    return error instanceof RequestFailure ? failureMessage(error) : "Live terminal data could not be loaded. Refresh to retry.";
  },
});
layout.setViewportCoordinator((change) => timeline.preserveLayout(change));
const browserConnection = new BrowserConnection({
  onStatus: (status) => {
    state.socketStatus = status;
    if (["disconnected", "connecting"].includes(status.state) && state.authenticated && !state.authenticating) {
      state.online = false;
      notice("connection-notice", "Reconnecting to the server. Your draft is kept; sending is paused.");
    }
    renderConnection();
    controls();
  },
  onReady: () => requestSync({ sessions: true, events: true, commands: true }),
  onChange: (change) => requestSync(change),
  onExpired: () => disconnect("Your session expired. Sign in again."),
});
const lifecycle = new WorkspaceLifecycle({
  layout, connection: browserConnection, authenticated: () => state.authenticated,
  onPresence: (visible) => { state.viewVisible = visible; controls(); updateReaders(); },
  refresh: () => requestSync({ sessions: true, events: true, commands: true }, 0),
});
const delivery = {
  sending: ["Submitting", "Waiting for a server receipt.", ""],
  queued: ["Dispatching", "Waiting for the Copilot adapter to confirm delivery.", "warn"],
  accepted: ["Accepted", "The adapter accepted the instruction. Agent execution may still be in progress.", "good"],
  completed: ["Handled", "Command handling completed; this is not agent task completion.", "good"],
  rejected: ["Rejected", "No retry was attempted. Inspect the target and capabilities.", "bad"],
  delivery_unknown: ["Unconfirmed", "Delivery is unknown. Inspect the agent before submitting the same instruction again.", "warn"],
};

function notify(message) {
  clearTimeout(toastTimer);
  ui.toast.textContent = message;
  ui.toast.hidden = false;
  toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 3500);
}

function notice(id, message = "") {
  ui[id].textContent = message;
  ui[id].hidden = !message;
}

function controlLabel(id, text) {
  (ui[id].querySelector("[data-label]") ?? ui[id]).textContent = text;
}

function connection(message, tone = "") {
  state.connectionMessage = message;
  renderConnection();
}

function renderConnection() {
  const socket = state.socketStatus;
  const fresh = socket.measuredAt && Date.now() - socket.measuredAt < 15000;
  const connected = state.authenticated && state.online && socket.state === "connected" && fresh;
  ui["connection-status"].className = `connection-dot${connected ? " connected" : ""}`;
  const latency = socket.latencyMs === null ? "" : `WebSocket latency: ${Math.round(socket.latencyMs)} ms`;
  const label = !state.authenticated ? state.restoring ? "Checking saved session" : "Sign in to connect"
    : connected ? latency : socket.state === "checking" ? "Checking server connection"
      : `${state.connectionMessage}. ${latency || `WebSocket ${socket.state}`}`;
  ui["connection-info"].textContent = label;
  ui["connection-status"].setAttribute("aria-label", label);
  ui["connection-latency"].textContent = label;
}

function renderAuth() {
  ui.disconnect.hidden = false;
  ui.disconnect.disabled = state.authBusy || state.restoring;
  ui.disconnect.textContent = state.signingOut ? "Signing out\u2026" : state.authenticated ? "Sign out" : "Sign in";
  ui["signout-retry"].disabled = state.authBusy || state.restoring;
  ui["signout-retry"].textContent = state.signingOut ? "Signing out\u2026" : "Retry sign out";
  ui.connect.disabled = state.authBusy || state.restoring || state.authenticating;
  ui.token.disabled = state.authBusy || state.restoring;
  controlLabel("connect", state.restoring ? "Checking session…" : state.authBusy || state.authenticating ? "Signing in…" : "Sign in");
  renderConnection();
  renderRefresh();
}

function renderRefresh() {
  const busy = Boolean(state.manualRefresh);
  for (const [id, noun] of [["refresh", "sessions"], ["machine-refresh", "machines"]]) {
    const button = ui[id];
    button.disabled = busy || !state.authenticated || state.restoring;
    button.setAttribute("aria-busy", String(busy));
    const label = state.manualRefresh === "queued" ? "Refresh queued"
      : state.manualRefresh === "active" ? `Refreshing ${noun}` : `Refresh ${noun}`;
    button.setAttribute("aria-label", label);
    button.title = label;
  }
}

function manualRefresh(change) {
  if (!state.authenticated || state.manualRefresh) return;
  state.manualRefresh = "queued";
  renderRefresh();
  requestSync(change, 0);
}

async function requestInventory(epoch, signal) {
  const manual = state.manualRefresh === "queued";
  if (manual) {
    state.manualRefresh = "active";
    renderRefresh();
  }
  try { return await request("/api/sessions", { signal }); }
  finally {
    if (manual && epoch === state.epoch) {
      state.manualRefresh = "";
      renderRefresh();
    }
  }
}

class RequestFailure extends Error {
  constructor(kind, status = 0) { super(kind); this.kind = kind; this.status = status; }
}

function failureMessage(error) {
  if (error instanceof RequestFailure) {
    if (error.kind === "auth") return "Your sign-in was rejected or expired. Sign in with a valid server token.";
    if (error.kind === "protocol") return "The server returned an incompatible response. Restart the updated abr server and reload this page.";
    if (error.kind === "network") return "The server is unreachable or the request timed out.";
    if (error.status === 403) return "This session does not permit that operation.";
    if (error.status === 409) return "The target changed or is no longer available. Confirm the current session before sending.";
    if (error.status === 404) return "The session or requested endpoint is unavailable.";
    if (error.status === 429) return "The server is busy. Wait before trying again.";
    if (error.status === 400 || error.status === 413) return "The instruction was rejected. Check its length and target.";
    if (error.status >= 500) return "The server could not complete the request. Inspect its local logs.";
  }
  return "The request could not be completed. Check the connection and try again.";
}

async function request(path, { method = "GET", body, signal, authorized = true, loginToken, allowMissing = false, json = true, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const epoch = state.epoch;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) throw new RequestFailure("cancelled");
  signal?.addEventListener("abort", cancel, { once: true });
  state.controllers.add(controller);
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const headers = { Accept: "application/json" };
    if (authorized && !state.authenticated) throw new RequestFailure("cancelled");
    if (loginToken) headers.Authorization = "Bearer " + loginToken;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response;
    try {
      // WebKit sends Origin: null for same-origin POSTs under no-referrer.
      response = await fetch(path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal, cache: "no-store", credentials: "same-origin",
        mode: "same-origin", redirect: "error", referrerPolicy: "same-origin",
      });
    } catch (error) {
      if (controller.signal.aborted) throw new RequestFailure(timedOut ? "network" : "cancelled");
      if (error instanceof TypeError) throw new RequestFailure("network");
      throw error;
    }
    if (epoch !== state.epoch) throw new RequestFailure("cancelled");
    if (response.status === 401) throw new RequestFailure("auth", response.status);
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) {
      const failure = new RequestFailure("http", response.status);
      if (response.headers.get("content-type")?.includes("application/json")) {
        try {
          const detail = await response.json();
          if (object(detail) && ["history_changed", "history_unavailable", "history_busy"].includes(detail.code)) {
            failure.code = detail.code;
            if (typeof detail.error === "string") failure.sourceMessage = detail.error.slice(0, 1024);
          }
        } catch (error) {
          if (controller.signal.aborted) throw new RequestFailure(timedOut ? "network" : "cancelled");
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
      throw failure;
    }
    if (!json) return null;
    try {
      const result = await response.json();
      if (epoch !== state.epoch) throw new RequestFailure("cancelled");
      return result;
    } catch (error) {
      if (controller.signal.aborted) throw new RequestFailure(timedOut ? "network" : "cancelled");
      if (error instanceof SyntaxError) throw new RequestFailure("protocol");
      throw error;
    }
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
    state.controllers.delete(controller);
  }
}

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value) => typeof value === "string" && value.length > 0;

function activateSession(data) {
  if (!object(data) || data.authenticated !== true || typeof data.expiresAt !== "string" || !Number.isFinite(Date.parse(data.expiresAt))) {
    throw new RequestFailure("protocol");
  }
  state.authenticated = true;
  state.authBusy = false;
  state.restoring = false;
  state.authenticating = true;
  connection("Connecting");
  renderAuth();
  browserConnection.start();
  requestSync({ sessions: true, events: true, commands: true });
}

async function restoreSession() {
  if (state.authenticated || state.authBusy) return;
  const epoch = state.epoch;
  state.restoring = true;
  renderAuth();
  try {
    const data = await request("/api/auth/session", { authorized: false });
    if (epoch === state.epoch) activateSession(data);
  } catch (error) {
    if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
    if (error instanceof RequestFailure && error.kind === "auth") {
      disconnect();
    } else {
      state.restoring = false;
      notice("auth-error", failureMessage(error));
      connection("Server unavailable");
      if (error instanceof RequestFailure && (error.kind === "network" || error.status >= 500)) {
        restoreTimer = setTimeout(() => void restoreSession(), 5000);
      }
    }
  } finally {
    if (epoch === state.epoch) { state.restoring = false; renderAuth(); }
  }
}

async function signIn() {
  if (state.authBusy || state.authenticating || state.restoring) return;
  const token = ui.token.value.trim();
  ui.token.value = "";
  if (!token) { notice("auth-error", "Enter a server access token."); return; }
  clearTimeout(restoreTimer);
  state.epoch++;
  const epoch = state.epoch;
  state.authBusy = true;
  notice("auth-error");
  renderAuth();
  try {
    const data = await request("/api/auth/login", { method: "POST", body: {}, authorized: false, loginToken: token });
    if (epoch === state.epoch) activateSession(data);
  } catch (error) {
    if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
    state.authenticating = false;
    notice("auth-error", failureMessage(error));
  } finally {
    if (epoch === state.epoch) { state.authBusy = false; renderAuth(); }
  }
}

async function signOut() {
  if (!state.authenticated) { ui.token.focus(); return; }
  if (state.authBusy) return;
  const epoch = state.epoch;
  state.authBusy = true;
  state.signingOut = true;
  renderAuth();
  controls();
  try {
    await request("/api/auth/logout", { method: "POST", body: {}, authorized: false });
    if (epoch === state.epoch) disconnect();
  } catch (error) {
    if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
    if (error instanceof RequestFailure && error.kind === "auth") disconnect();
    else ui["signout-notice"].hidden = false;
  } finally {
    if (epoch === state.epoch) { state.authBusy = false; state.signingOut = false; renderAuth(); controls(); }
  }
}
function validSession(session) {
  return object(session) && ["id", "nativeSessionId", "machineId", "generation"].every((key) => nonempty(session[key]))
    && typeof session.title === "string" && typeof session.cwd === "string" && Object.hasOwn(sourceLabels, session.adapter)
    && Object.hasOwn(activityLabels, session.activity) && typeof session.connected === "boolean"
    && typeof session.updatedAt === "string" && Number.isFinite(Date.parse(session.updatedAt))
    && (session.pid === undefined || (Number.isSafeInteger(session.pid) && session.pid > 0))
    && object(session.capabilities) && ["read", "prompt", "interrupt", "terminal"].every((key) => typeof session.capabilities[key] === "boolean")
    && validInputCapabilities(session.capabilities.input);
}

function validMachine(machine) {
  return object(machine) && nonempty(machine.id) && typeof machine.connected === "boolean"
    && (machine.hostname === undefined || (nonempty(machine.hostname) && machine.hostname.trim().length > 0 && machine.hostname.length <= 255))
    && (machine.lastSeenAt === undefined || (typeof machine.lastSeenAt === "string" && Number.isFinite(Date.parse(machine.lastSeenAt))));
}

function validResult(result, command) {
  return object(result) && result.commandId === command.id && result.sessionId === command.sessionId
    && result.generation === command.generation && result.status !== "sending" && Object.hasOwn(delivery, result.status)
    && (result.error === undefined || typeof result.error === "string")
    && (result.output === undefined || typeof result.output === "string")
    && (result.mode === undefined || ["auto", "enqueue", "immediate"].includes(result.mode));
}

function currentSession() { return state.sessions.find((session) => session.id === state.selection?.id); }
function confirmedTarget() {
  const session = currentSession();
  return session && !state.selection.needsConfirmation && session.generation === state.selection.generation ? session : null;
}
function draftKey(selection) { return `${selection.id}\0${selection.generation}`; }
function storeDraft() {
  if (!state.selection) return;
  const key = draftKey(state.selection);
  if (ui.message.value || input.mode !== input.defaultMode) state.drafts.set(key, { text: ui.message.value, mode: input.mode });
  else state.drafts.delete(key);
  renderDraftIndicator(state.cards.get(state.selection.id));
}

function renderDraftIndicator(card) {
  if (!card) return;
  const id = card.dataset.sessionId;
  const selected = state.selection?.id === id;
  const text = selected ? ui.message.value : state.drafts.get(draftKey({ id, generation: card.dataset.generation }))?.text;
  const status = text ? selected && state.selection.needsConfirmation ? "locked" : "draft" : "";
  if (card.dataset.draftState === status) return;
  card.dataset.draftState = status;
  const indicator = card.querySelector(".card-draft");
  indicator.hidden = !status;
  indicator.textContent = status === "locked" ? "Locked draft" : status ? "Draft" : "";
  indicator.title = status === "locked" ? "Unsent text is locked to the previously selected binding."
    : status ? "Unsent text in this browser tab." : "";
}

function setSidebar(open) {
  open = Boolean(open && state.page === "sessions");
  if (open && ui["inspector-dialog"].open) ui["inspector-dialog"].close();
  if (!open && mobile.matches && ui["session-browser"].contains(document.activeElement)) ui["sidebar-toggle"].focus({ preventScroll: true });
  state.sidebarOpen = open;
  if (open) { layout.close(); timeline.setIndexOpen(false); }
  ui["session-panel"].classList.toggle("is-open", open);
  ui["sessions-page"].classList.toggle("sidebar-open", open && mobile.matches);
  ui["session-browser"].inert = mobile.matches && !open;
  ui.workspace.inert = mobile.matches && open;
  ui["sidebar-toggle"].setAttribute("aria-expanded", String(open));
  ui["sidebar-toggle"].setAttribute("aria-label", open ? "Hide sessions" : "Show sessions");
}

function setPage(page, focus = true) {
  if (state.page === page) return;
  storeDraft();
  layout.close();
  input.close();
  setSidebar(false);
  if (page !== "sessions") { timeline.setVisible(false); terminal.setVisible(false); }
  state.page = page;
  for (const name of ["sessions", "machines", "connect"]) {
    const selected = name === page;
    ui[`${name}-page`].hidden = !selected;
    ui[`${name}-tab`].setAttribute("aria-selected", String(selected));
    ui[`${name}-tab`].tabIndex = selected ? 0 : -1;
  }
  controls();
  if (page === "sessions") { updateReaders(); layout.resizeComposer(); }
  else if (page === "machines") renderMachines();
  if (focus) ui[`${page}-tab`].focus({ preventScroll: true });
}

function openInspector() {
  if (!state.selection || ui["inspector-dialog"].open) return;
  resetInspectorCopy();
  setSidebar(false);
  layout.setMenu(false, false);
  ui["inspector-dialog"].showModal();
  ui["session-inspector"].scrollTop = 0;
  renderSessionActivity();
  ui["inspector-toggle"].setAttribute("aria-expanded", "true");
  ui["inspector-close"].focus();
}

function inspectorCopyIdentity(session = currentSession()) {
  return JSON.stringify([state.selection?.id, state.selection?.generation, session?.generation, session?.cwd]);
}

function resetInspectorCopy() {
  inspectorCopyVersion++;
  notice("session-copy-feedback");
  notice("workspace-copy-feedback");
}

function copyInspectorField(field) {
  const session = currentSession();
  const value = field === "session" ? state.selection?.id : session?.cwd;
  const feedback = field === "session" ? "session-copy-feedback" : "workspace-copy-feedback";
  if (!value) {
    notice(feedback, field === "session" ? "No session is selected." : "Workspace path is unavailable.");
    return;
  }
  resetInspectorCopy();
  const version = inspectorCopyVersion;
  const binding = inspectorCopyIdentity(session);
  void render.copy(value, field === "session" ? "Session ID copied" : "Workspace path copied", message => {
    if (!ui["inspector-dialog"].open || version !== inspectorCopyVersion || binding !== inspectorCopyIdentity()) return;
    notice(feedback, message);
  });
}

function renderSessionActivity() {
  const section = ui["session-activity"];
  const list = ui["session-activity-list"];
  if (timeline.session?.adapter !== "extension") {
    section.hidden = true;
    list.replaceChildren();
    delete list.dataset.revision;
    return;
  }
  if (!ui["inspector-dialog"].open) return;
  section.hidden = false;
  const revision = `${timeline.version}:${timeline.lifecycle.version}`;
  if (list.dataset.revision === revision) return;
  list.dataset.revision = revision;
  const entries = timeline.lifecycle.entries;
  list.replaceChildren(...entries.slice().reverse().map((entry) => render.lifecycleEntry(entry)));
  ui["session-activity-empty"].hidden = entries.length > 0;
}

function terminalSource(session) { return session?.adapter === "tmux" || session?.adapter === "herdr"; }
function updateReaders() {
  const session = currentSession();
  const liveTerminal = terminalSource(session) || Boolean(state.selection && terminal.session?.id === state.selection.id);
  const visible = state.authenticated && state.viewVisible && state.page === "sessions" && Boolean(state.selection);
  ui["conversation-view"].hidden = liveTerminal;
  ui["terminal-view"].hidden = !liveTerminal;
  timeline.setVisible(visible && !liveTerminal && Boolean(session?.capabilities.read), {
    retainInteraction: state.authenticated && !state.viewVisible && state.page === "sessions" && !liveTerminal,
  });
  terminal.updateSession(session);
  terminal.setVisible(visible && liveTerminal);
}

function controls() {
  if (state.selection) renderDraftIndicator(state.cards.get(state.selection.id));
  const session = currentSession();
  const target = confirmedTarget();
  const uuidAvailable = supportsSecureIds();
  const terminalAllowed = !session?.capabilities.terminal || ui["terminal-consent"].checked;
  const ready = Boolean(state.viewVisible && state.page === "sessions" && target?.connected && state.online && state.socketStatus.state === "connected" && !state.authBusy && !state.sending && uuidAvailable && terminalAllowed);
  state.canSend = Boolean(ready && session?.capabilities.prompt && ui.message.value.trim() && input.valid && ui.message.value.length <= 65536 && state.commands.size < MAX_COMMANDS);
  ui["message-form"].dataset.canSend = String(state.canSend);
  ui["message-form"].setAttribute("aria-busy", String(state.sending));
  const model = safe(currentModelName(session));
  if (ui["composer-model"].textContent !== model) ui["composer-model"].textContent = model;
  ui["composer-model"].hidden = !model;
  ui["composer-model"].title = model;
  input.setEnabled(ready && session?.capabilities.prompt);
  ui.message.readOnly = !target || !session?.capabilities.prompt || state.sending;
  ui.interrupt.hidden = !session?.capabilities.interrupt;
  ui.interrupt.disabled = !ready;
  ui["terminal-warning"].hidden = !session?.capabilities.terminal;
  ui["confirm-generation"].disabled = !session || !state.online || state.sending;
  ui["character-count"].hidden = ui.message.value.length < 60000;
  ui["character-count"].textContent = `${(65536 - ui.message.value.length).toLocaleString()} characters left`;
  ui["composer-target"].hidden = state.commands.size < MAX_COMMANDS;
  ui["composer-target"].textContent = state.commands.size >= MAX_COMMANDS ? "Receipt limit reached. Clear resolved entries." : "";
  const userNavigation = state.page === "sessions" && session?.adapter === "extension";
  ui["user-message-rail"].hidden = !userNavigation;
  ui["user-index-toggle"].hidden = !userNavigation;
  ui["inspector-toggle"].hidden = state.page !== "sessions" || !state.selection;
  ui["sidebar-toggle"].hidden = !state.authenticated || state.page !== "sessions";
  if (state.confirmation) {
    const valid = ready && state.confirmation.id === target.id && state.confirmation.generation === target.generation;
    ui["confirm-interrupt"].disabled = !valid;
    notice("interrupt-error", valid ? "" : "The target or connection changed. Cancel and select the session again.");
  }
}

function shortMachineId(id) {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function machineLabel(id) {
  const hostname = state.inventory.machineById.get(id)?.hostname;
  return hostname ? `${hostname} (${shortMachineId(id)})` : `Machine ${shortMachineId(id)}`;
}

function restoreListFocus(list, focused) {
  if (focused && list.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

function renderFilterScope(name, label = "") {
  ui[`${name}-scope`].hidden = !label;
  const text = safe(label);
  const element = ui[`${name}-scope-label`];
  if (element.textContent !== text) element.textContent = text;
}

function renderSessions() {
  const showSecondary = ui["secondary-sources"].checked || ui["source-filter"].value !== "all";
  const { counts } = state.inventory.view(showSecondary);
  for (const [id, value] of Object.entries({
    "filter-all": counts.total, "filter-working": counts.working,
    "filter-attention": counts.attention, "filter-offline": counts.offline,
  })) ui[id].textContent = String(value);
  const machines = state.inventory.machines;
  const machineSignature = JSON.stringify(machines.map((id) => [id, state.inventory.machineById.get(id)?.hostname]));
  if (ui["machine-filter"].dataset.machines !== machineSignature) {
    const selected = ui["machine-filter"].value;
    const options = [node("option", "", "All machines"), ...machines.map((machine) => {
      const option = node("option", "", machineLabel(machine));
      option.value = machine; option.title = safe(machine); return option;
    })];
    options[0].value = "all";
    ui["machine-filter"].replaceChildren(...options);
    ui["machine-filter"].value = machines.includes(selected) ? selected : "all";
    ui["machine-filter"].dataset.machines = machineSignature;
  }
  const machine = ui["machine-filter"].value;
  const showMachineContext = machine === "all" && state.inventory.sessionMachineCount > 1;
  renderFilterScope("status", { working: "Working", attention: "Attention", offline: "Offline" }[state.status]);
  renderFilterScope("source", ui["source-filter"].value === "all" ? "" : sourceLabels[ui["source-filter"].value]);
  renderFilterScope("machine", machine === "all" ? "" : machineLabel(machine));
  renderFilterScope("secondary", ui["secondary-sources"].checked ? "Secondary observations" : "");
  ui["machine-scope"].title = machine === "all" ? "" : safe(machine);
  const activeFilters = Number(state.status !== "all") + Number(ui["source-filter"].value !== "all") +
    Number(machine !== "all") + Number(ui["secondary-sources"].checked);
  ui["filter-toggle"].dataset.active = String(activeFilters > 0);
  ui["filter-toggle"].setAttribute("aria-label", activeFilters ? `Filter sessions (${activeFilters} active)` : "Filter sessions");
  ui["active-filters"].hidden = activeFilters === 0;
  const matches = state.inventory.filter({
    query: ui["session-search"].value, status: state.status,
    source: ui["source-filter"].value, machine: ui["machine-filter"].value,
  }, showSecondary);
  const visible = matches.slice(0, state.visibleSessions);
  const focusedCard = ui["session-list"].contains(document.activeElement) ? document.activeElement : null;
  const ids = new Set(visible.map((session) => session.id));
  for (const [id, card] of state.cards) {
    if (!ids.has(id)) { card.remove(); state.cards.delete(id); }
  }
  visible.forEach((session, index) => {
    let card = state.cards.get(session.id);
    if (!card) {
      card = node("button", "session-card");
      card.type = "button";
      card.dataset.sessionId = session.id;
      card.addEventListener("click", () => selectSession(session.id));
      state.cards.set(session.id, card);
    }
    const selected = state.selection?.id === session.id;
    card.setAttribute("aria-pressed", String(selected));
    card.dataset.generation = session.generation;
    const status = sessionStatus(session);
    const hostname = showMachineContext ? state.inventory.machineById.get(session.machineId)?.hostname ?? "" : null;
    const signature = JSON.stringify([session.title, session.cwd, session.pid, session.adapter, status.label, session.capabilities.prompt, selected, hostname, session.machineId]);
    if (cardSignatures.get(card) !== signature) {
      const heading = node("span", "card-heading");
      const title = node("span", "card-title", session.title || session.nativeSessionId);
      const source = node("span", "card-source", session.adapter === "extension" ? "SDK" : session.adapter === "process" ? "Process" : session.adapter);
      source.title = sourceLabels[session.adapter];
      heading.append(title, source);
      const path = node("span", "card-path", readablePath(session.cwd)); path.title = safe(session.cwd);
      const context = node("span", "card-context");
      const draft = node("span", "card-draft");
      draft.hidden = true;
      context.append(path, draft, node("span", "card-status", status.label));
      card.replaceChildren(heading, context);
      if (hostname !== null) {
        const identity = node("span", "card-machine");
        identity.append(node("span", "card-machine-name", hostname || "Unnamed machine"), " ",
          node("span", "card-machine-id", shortMachineId(session.machineId)));
        identity.title = safe(`${hostname || "Unnamed machine"}\n${session.machineId}`);
        card.append(identity);
      }
      delete card.dataset.draftState;
      card.title = safe(`${session.title}\n${session.cwd}\n${session.id}`);
      cardSignatures.set(card, signature);
    }
    renderDraftIndicator(card);
    const position = ui["session-list"].children[index];
    if (position !== card) ui["session-list"].insertBefore(card, position ?? null);
  });
  // Moving an existing card with insertBefore can drop keyboard focus.
  restoreListFocus(ui["session-list"], focusedCard);
  ui["no-sessions"].hidden = matches.length !== 0;
  const scopedMachine = state.inventory.machineById.get(machine);
  ui["no-sessions-help"].textContent = scopedMachine?.sessions === 0
    ? scopedMachine.connected ? "No sessions recorded on this machine. Load the abr extension in a Copilot session on this machine."
      : "No sessions recorded on this machine. Reconnect its abr daemon and load the Copilot extension."
    : counts.total ? "No sessions match these filters." : "Start abr daemon and load the Copilot extension to register a session.";
  ui["clear-filters"].hidden = counts.total === 0 && activeFilters === 0 && !ui["session-search"].value.trim();
  ui["more-sessions"].hidden = visible.length >= matches.length;
  ui["session-matches"].textContent = `${visible.length} of ${matches.length} ${showSecondary ? "sources" : "sessions"}`;
  ui["registry-footer"].hidden = visible.length === counts.total && matches.length === counts.total;
  for (const button of ui["status-filters"].querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.status === state.status));
}

function browseMachine(id) {
  if (!state.inventory.machines.includes(id)) {
    notify("That machine is no longer listed.");
    return;
  }
  const selected = currentSession();
  setPage("sessions", false);
  clearFilters(id);
  timeline.setIndexOpen(false);
  setSidebar(mobile.matches);
  (ui["session-list"].querySelector("button") ?? ui["filter-toggle"]).focus({ preventScroll: true });
  if (selected && selected.machineId !== id) notify("Session list filtered; the current conversation and draft are unchanged.");
}

function renderMachines() {
  if (state.page !== "machines") return;
  const machines = state.inventory.machineGroups;
  const query = ui["machine-search"].value;
  const status = ui["machine-status-filter"].value;
  const matches = filterMachines(machines, { query, status });
  const visible = matches.slice(0, state.visibleMachines);
  const ids = new Set(visible.map((machine) => machine.id));
  const focusedAction = ui["machine-list"].contains(document.activeElement) ? document.activeElement : null;
  for (const [id, row] of state.machineRows) if (!ids.has(id)) { row.remove(); state.machineRows.delete(id); }
  for (const [index, machine] of visible.entries()) {
    let row = state.machineRows.get(machine.id);
    if (!row) {
      row = node("tr", "machine-row");
      row.dataset.machineId = machine.id;
      const identity = node("td", "machine-identity");
      identity.append(node("strong", "machine-name"), node("code", "", machine.id));
      const count = node("td", "machine-sessions");
      count.append(node("span", "machine-count"), node("span", "machine-count-label"), node("span", "machine-session-detail"));
      const connection = node("td", "machine-connection");
      const contact = node("span", "machine-contact");
      contact.append(node("span", "machine-contact-label", "Last contact"), node("time"));
      connection.append(node("span", "machine-connection-label", "Daemon"), node("span", "machine-status"), contact);
      const actions = node("td", "machine-actions");
      const actionGroup = node("div", "machine-row-actions");
      const copyId = node("button", "button text-button machine-copy", "Copy ID");
      copyId.type = "button";
      copyId.title = "Copy machine ID";
      copyId.setAttribute("aria-label", safe(`Copy machine ID ${machine.id}`));
      copyId.addEventListener("click", () => void render.copy(machine.id, "Machine ID copied"));
      const browse = node("button", "button secondary machine-browse", "View sessions");
      browse.type = "button";
      browse.setAttribute("aria-label", safe(`View sessions on machine ${machine.id}`));
      browse.addEventListener("click", (event) => {
        event.stopPropagation();
        browseMachine(machine.id);
      });
      actionGroup.append(copyId, browse);
      actions.append(actionGroup);
      row.append(identity, count, connection, actions);
      state.machineRows.set(machine.id, row);
    }
    const signature = JSON.stringify(machine);
    if (cardSignatures.get(row) !== signature) {
      const name = row.querySelector(".machine-name");
      name.textContent = machine.hostname || "Unnamed machine";
      name.title = machine.hostname || "This daemon has not reported a hostname.";
      row.querySelector(".machine-count").textContent = machine.sessions.toLocaleString();
      row.querySelector(".machine-count-label").textContent = machine.sessions === 1 ? "session" : "sessions";
      row.querySelector(".machine-session-detail").textContent = `${machine.connectedSessions.toLocaleString()} connected`;
      row.querySelector(".machine-status").textContent = machine.connected ? "Online" : "Offline";
      const time = row.querySelector(".machine-contact time");
      time.textContent = machine.lastSeenAt ? machineContactTime.format(new Date(machine.lastSeenAt)) : "Not recorded";
      if (machine.lastSeenAt) {
        time.dateTime = machine.lastSeenAt;
        time.title = new Date(machine.lastSeenAt).toLocaleString();
      } else {
        time.removeAttribute("datetime");
        time.removeAttribute("title");
      }
      row.dataset.connected = String(machine.connected);
      cardSignatures.set(row, signature);
    }
    const position = ui["machine-list"].children[index];
    if (position !== row) ui["machine-list"].insertBefore(row, position ?? null);
  }
  restoreListFocus(ui["machine-list"], focusedAction);
  ui["no-machines"].hidden = matches.length > 0;
  ui["machines-table"].hidden = matches.length === 0;
  ui["no-machines"].textContent = machines.length ? "No machines match these filters." : "No machines recorded. Connect an abr daemon to this server.";
  ui["clear-machine-search"].hidden = matches.length > 0 || (!query.trim() && status === "all");
  ui["more-machines"].hidden = visible.length === matches.length;
  const summary = visible.length < matches.length ? `${visible.length} of ${matches.length} machines`
    : `${matches.length} ${matches.length === 1 ? "machine" : "machines"}`;
  if (ui["machine-matches"].textContent !== summary) ui["machine-matches"].textContent = summary;
  ui["machine-total"].textContent = `${machines.length.toLocaleString()} total, ${state.inventory.onlineMachines.toLocaleString()} online`;
}

function renderTarget() {
  const session = currentSession();
  const copyBinding = inspectorCopyIdentity(session);
  if (copyBinding !== inspectorCopyBinding) {
    inspectorCopyBinding = copyBinding;
    resetInspectorCopy();
  }
  ui["choose-session"].hidden = Boolean(state.selection);
  ui["selected-workspace"].hidden = !state.selection;
  const errorHost = state.selection ? ui["composer-feedback"] : ui.workspace;
  if (ui["action-error"].parentElement !== errorHost) errorHost.prepend(ui["action-error"]);
  if (!state.selection) { controls(); updateReaders(); return; }
  input.configure(draftKey(state.selection), inputOptions(session));
  ui["inspector-session-title"].textContent = safe(session?.title || state.selection.id);
  ui["message-form"].setAttribute("aria-label", safe(`Message ${session?.title || state.selection.id}`));
  ui["target-source"].textContent = session ? sourceLabels[session.adapter] : "Unavailable";
  ui["target-machine"].textContent = safe(session ? machineLabel(session.machineId) : "");
  ui["target-machine"].title = safe(session?.machineId ?? "");
  ui["target-machine"].setAttribute("aria-label", safe(session?.machineId ?? ""));
  ui["target-path"].textContent = safe(session?.cwd || "No workspace path");
  ui["copy-workspace"].hidden = !session?.cwd?.trim();
  ui["target-pid"].textContent = session?.pid ? `PID ${session.pid}` : "PID unavailable";
  ui["target-capability"].textContent = session?.capabilities.prompt ? session.capabilities.terminal ? "Terminal control, best effort" : "Messages and interruption" : "Read-only observation";
  ui["target-generation"].textContent = safe(`Session: ${state.selection.id}\nConfirmed generation: ${state.selection.generation}${session && state.selection.needsConfirmation ? `\nCurrent generation: ${session.generation}` : ""}`);
  const status = session ? sessionStatus(session) : { label: "Unavailable", tone: "offline" };
  ui["inspector-session-status"].textContent = status.label;
  ui["generation-notice"].hidden = !state.selection.needsConfirmation;
  let message = "";
  if (!session) message = "This session is no longer listed. Choose an available session; no instruction will be redirected automatically.";
  else if (!session.connected && !terminalSource(session)) message = "Session offline. Reading history requires its daemon and Copilot files; command delivery is disabled.";
  else if (session.activity === "waiting_permission" || session.activity === "waiting_input") message = "This session needs local handling. Respond in the Copilot terminal; remote approval is not enabled.";
  else if (!session.capabilities.read) message = "Process discovery only. Load the abr extension to read the conversation and send instructions.";
  notice("session-notice", message);
  if (session && !session.capabilities.read) ui["history-empty"].textContent = "No conversation available for this source.";
  controls();
  updateReaders();
}

function selectSession(id) {
  const session = state.sessions.find((item) => item.id === id);
  if (!session) { notice("action-error", "That session is no longer available."); return; }
  if (state.selection?.id === id && state.selection.generation === session.generation && !state.selection.needsConfirmation) { setSidebar(false); return; }
  const reconfirming = state.selection?.id === id && state.selection.needsConfirmation;
  storeDraft();
  state.revision++;
  state.selection = { id, generation: session.generation, needsConfirmation: false };
  state.inputVersion++;
  if (reconfirming) state.drafts.delete(draftKey(state.selection));
  const draft = state.drafts.get(draftKey(state.selection));
  ui.message.value = draft?.text ?? "";
  input.configure(draftKey(state.selection), inputOptions(session), draft?.mode);
  notice("draft-notice");
  ui["terminal-consent"].checked = false;
  if (terminalSource(session)) { timeline.clear(); terminal.select(session); }
  else {
    terminal.clear();
    if (session.capabilities.read) timeline.select(session);
    else timeline.clear();
  }
  browserConnection.subscribe(session.capabilities.read && !terminalSource(session) ? session.id : null);
  layout.close();
  notice("action-error");
  renderSessions();
  renderTarget();
  setSidebar(false);
  (terminalSource(session) ? ui["terminal-content"] : ui.events).focus({ preventScroll: true });
  layout.resizeComposer();
  requestSync({ events: true, commands: true });
}

function requireConfirmation() {
  if (!state.selection || state.selection.needsConfirmation) return;
  state.selection.needsConfirmation = true;
  state.revision++;
  ui["terminal-consent"].checked = false;
  renderTarget();
}

function unresolved(record) {
  return record.status === "queued" || record.status === "sending" || record.status === "delivery_unknown";
}

function pruneCommands() {
  for (const [id, record] of state.commands) {
    if (state.commands.size <= 50) break;
    if (!unresolved(record)) { record.element?.remove(); state.commands.delete(id); }
  }
}

function refreshDeliveryPanel() {
  const pending = [...state.commands.values()].filter(unresolved).length;
  ui["delivery-count"].textContent = String(state.commands.size);
  ui["delivery-panel"].hidden = state.commands.size === 0;
  ui["delivery-summary"].hidden = pending === 0;
  ui["delivery-summary"].textContent = pending ? `${pending} pending` : "";
  ui["clear-deliveries"].disabled = pending === state.commands.size;
}

function dismissReceipt(id) {
  const record = state.commands.get(id);
  if (!record) return;
  if (unresolved(record)) {
    notify("Unconfirmed delivery must stay visible until it is resolved.");
    return;
  }
  record.element?.remove();
  state.commands.delete(id);
  refreshDeliveryPanel();
  controls();
}

function renderCommand(record) {
  const [statusLabel, description, tone] = delivery[record.status];
  const label = record.status === "accepted" && record.resultMode === "enqueue" ? "Queue accepted" : statusLabel;
  if (!record.element) { record.element = node("li", "command"); ui["command-list"].prepend(record.element); }
  record.element.dataset.commandId = record.command.id;
  const top = node("div", "command-top");
  const action = record.command.kind === "slash" ? `/${slashName(record.command.text)}` : record.command.kind === "prompt" ? "Instruction" : "Interrupt";
  const title = node("strong", "", `${action} · ${record.title}`);
  title.title = safe(`${action} · ${record.title}`);
  const actions = node("div", "command-actions");
  actions.append(node("span", `badge ${tone}`, label));
  if (!unresolved(record)) {
    const dismiss = node("button", "button text-button compact command-dismiss", "Dismiss");
    dismiss.type = "button";
    dismiss.setAttribute("aria-label", `Dismiss receipt ${record.command.id}`);
    dismiss.title = "Remove this resolved receipt from this view";
    dismiss.addEventListener("click", () => dismissReceipt(record.command.id));
    actions.append(dismiss);
  }
  top.append(title, actions);
  const previousTop = record.element.querySelector(":scope > .command-top");
  if (previousTop) previousTop.replaceWith(top);
  else record.element.append(top);
  let details = record.element.querySelector(":scope > .command-details");
  if (!details) {
    details = node("details", "command-details");
    const summary = node("summary", "", `Details · ${shortMachineId(record.machineId)} · ${record.machineName || "Unnamed machine"}`);
    summary.title = safe(`Target machine: ${record.machineName || "Unnamed machine"}\n${record.machineId}`);
    details.append(summary,
      node("p", "command-detail", `Receipt ${record.command.id}`),
      node("p", "command-detail", `Session ${record.command.sessionId}`),
      node("p", "command-detail", `Machine ${record.machineName || "Unnamed machine"} (${record.machineId})`),
      node("p", "command-detail", `Generation ${record.command.generation}`));
    if (record.command.kind !== "interrupt") details.append(node("pre", "command-detail", record.command.text));
    record.element.append(details);
  }
  const mode = details.querySelector(".command-mode");
  if (record.resultMode) {
    const text = `Input mode: ${record.resultMode}`;
    if (!mode) details.append(node("p", "command-detail command-mode", text));
    else if (mode.textContent !== text) mode.textContent = text;
  } else mode?.remove();
  const error = record.element.querySelector(":scope > .command-error");
  if (record.status === "rejected" || record.status === "delivery_unknown") {
    const text = safe(record.error ?? description);
    if (!error) record.element.insertBefore(node("p", "field-help command-error", text), details);
    else if (error.textContent !== text) error.textContent = text;
  } else error?.remove();
  const output = record.element.querySelector(":scope > .command-output");
  if (record.output) {
    const text = safe(record.output);
    if (!output) record.element.append(node("pre", "command-output", text));
    else if (output.textContent !== text) output.textContent = text;
  } else output?.remove();
  ui["delivery-panel"].hidden = false;
  if (record.status === "rejected" || record.status === "delivery_unknown" || record.output) ui["delivery-panel"].open = true;
  pruneCommands();
  refreshDeliveryPanel();
  ui["command-announcement"].textContent = `${record.command.kind}: ${label}. ${description}`;
}

function updateCommand(record, status, result = {}) {
  if (record.status !== status || record.error !== result.error || record.output !== result.output || record.resultMode !== result.mode) {
    record.status = status;
    record.error = result.error;
    record.output = result.output;
    record.resultMode = result.mode;
    renderCommand(record);
  }
  if (status === "rejected" && record.clearedVersion === state.inputVersion && record.command.kind !== "interrupt" &&
      state.selection?.id === record.command.sessionId && state.selection.generation === record.command.generation && !ui.message.value) {
    ui.message.value = record.command.text;
    input.update();
    state.inputVersion++;
    storeDraft();
    layout.resizeComposer();
    notice("draft-notice", "Not delivered. Input restored; no retry sent.");
  }
}

async function refreshCommands(epoch, signal) {
  for (const record of state.commands.values()) {
    if (signal.aborted || epoch !== state.epoch) return;
    if (!unresolved(record) || record.status === "sending") continue;
    const data = await request(`/api/commands/${encodeURIComponent(record.command.id)}`, { signal, allowMissing: true });
    if (epoch !== state.epoch || signal.aborted) return;
    if (data === null) { updateCommand(record, "delivery_unknown"); continue; }
    if (!object(data) || !validResult(data.result, record.command) || !object(data.command) ||
        data.command.id !== record.command.id || data.command.sessionId !== record.command.sessionId ||
        data.command.generation !== record.command.generation || data.command.kind !== record.command.kind) throw new RequestFailure("protocol");
    updateCommand(record, data.result.status, data.result);
  }
}

async function runSync(epoch, signal) {
  const refreshInventory = state.forceSessions || state.authenticating;
  const refreshEvents = state.syncEvents || refreshInventory;
  const refreshReceipts = state.syncCommands;
  state.forceSessions = state.syncEvents = state.syncCommands = false;
  try {
    if (refreshInventory) {
      const data = await requestInventory(epoch, signal);
      if (epoch !== state.epoch || signal.aborted) return;
      if (!object(data) || !Array.isArray(data.sessions) || !data.sessions.every(validSession) ||
          new Set(data.sessions.map((session) => session.id)).size !== data.sessions.length ||
          !Array.isArray(data.machines) || !data.machines.every(validMachine)) throw new RequestFailure("protocol");
      const machineIds = new Set(data.machines.map((machine) => machine.id));
      if (machineIds.size !== data.machines.length || data.sessions.some((session) => !machineIds.has(session.machineId))) throw new RequestFailure("protocol");
      const firstConnection = state.authenticating;
      state.sessions = data.sessions;
      state.inventory = new SessionInventory(state.sessions, data.machines);
      if (firstConnection && mobile.matches) setSidebar(true);
      const session = currentSession();
      if (session && session.generation !== state.selection.generation) requireConfirmation();
      renderSessions();
      renderMachines();
      renderTarget();
    }
    state.online = true;
    state.authenticating = false;
    ui["auth-screen"].hidden = true;
    ui.app.hidden = false;
    ui.disconnect.hidden = false;
    ui.connect.disabled = false;
    renderAuth();
    const selected = currentSession();
    if (selected && !terminalSource(selected) && refreshEvents) {
      try { await timeline.sync(selected, signal); }
      catch (error) { if (!timeline.handleSourceError(error)) throw error; }
    }
    if (timeline.moreSync) { state.syncQueued = true; state.syncEvents = true; }
    if (epoch !== state.epoch || signal.aborted) return;
    if (refreshReceipts) await refreshCommands(epoch, signal);
    if (epoch !== state.epoch || signal.aborted) return;
    connection("Connected", "good");
    notice("connection-notice");
    controls();
  } catch (error) {
    if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
    if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
    state.online = false;
    state.forceSessions ||= refreshInventory;
    state.syncEvents ||= refreshEvents;
    state.syncCommands ||= refreshReceipts;
    connection("Reconnecting", "bad");
    notice("connection-notice", `${failureMessage(error)} Retrying automatically; instructions are paused.`);
    if (state.authenticating) notice("auth-error", `${failureMessage(error)} Retrying your saved session.`);
    controls();
  }
}

function requestSync(change = {}, delay = 40) {
  state.forceSessions ||= change.sessions === true;
  state.syncEvents ||= change.events === true;
  state.syncCommands ||= change.commands === true;
  if (!state.authenticated) return;
  state.syncQueued = true;
  if (state.syncPromise || state.sending || state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    state.syncQueued = false;
    const controller = new AbortController();
    state.syncController = controller;
    const promise = runSync(state.epoch, controller.signal);
    state.syncPromise = promise;
    void promise.finally(() => {
      if (state.syncPromise === promise) { state.syncPromise = null; state.syncController = null; }
      if (state.authenticated && !state.sending && (state.syncQueued || !state.online)) requestSync({}, state.online ? 40 : RETRY_MS);
    });
  }, delay);
}

async function sendCommand(kind, expected) {
  const session = confirmedTarget();
  const text = ui.message.value;
  if (kind === "prompt" && slashName(text) !== null) kind = "slash";
  const capability = kind === "slash" ? "prompt" : kind;
  if (!state.viewVisible || state.page !== "sessions" || !session?.connected || !state.online || state.socketStatus.state !== "connected" || state.authBusy || state.sending || !session.capabilities[capability] || state.commands.size >= MAX_COMMANDS ||
      (session.capabilities.terminal && !ui["terminal-consent"].checked) ||
      (expected && (expected.id !== session.id || expected.generation !== session.generation))) {
    notice("action-error", "Submission is unavailable. Check the connection, generation, capabilities and pending receipts."); return;
  }
  if (kind !== "interrupt" && (!text.trim() || text.length > 65536)) { notice("action-error", "Enter an instruction between 1 and 65,536 characters."); return; }
  if (kind !== "interrupt" && !input.valid) {
    input.update();
    if (input.incomplete) input.complete(true);
    return;
  }
  if (!supportsSecureIds()) { notice("action-error", "Secure randomness is unavailable in this browser."); return; }
  const command = { id: commandId(), sessionId: session.id, generation: session.generation, kind };
  if (kind !== "interrupt") command.text = text;
  if (kind === "prompt" && session.capabilities.input) command.mode = input.mode;
  const epoch = state.epoch;
  const revision = state.revision;
  state.sending = true;
  clearTimeout(state.timer);
  state.timer = null;
  state.syncController?.abort();
  notice("action-error");
  controls();
  await state.syncPromise;
  if (epoch !== state.epoch) return;
  let record;
  try {
    if (revision !== state.revision || !confirmedTarget() || !currentSession()?.connected) { notice("action-error", "The target changed before submission. Nothing was sent."); return; }
    record = {
      command, title: session.title || session.id, machineId: session.machineId,
      machineName: state.inventory.machineById.get(session.machineId)?.hostname,
      status: "sending", createdAt: Date.now(),
    };
    state.commands.set(command.id, record);
    renderCommand(record);
    const data = await request("/api/commands", { method: "POST", body: command });
    if (epoch !== state.epoch) return;
    if (!object(data) || !validResult(data.result, command)) throw new RequestFailure("protocol");
    updateCommand(record, data.result.status, data.result);
    if (data.result.status === "rejected") notice("action-error", "The adapter rejected the instruction. Inspect its capabilities and local logs.");
    if (kind !== "interrupt" && data.result.status !== "rejected") {
      state.drafts.delete(draftKey({ id: session.id, generation: session.generation }));
      if (revision === state.revision && ui.message.value === text) {
        ui.message.value = "";
        record.clearedVersion = ++state.inputVersion;
        input.update();
        notice("draft-notice", data.result.status === "delivery_unknown" ? "Delivery unconfirmed. Check the receipt before retrying." : "");
      }
    }
  } catch (error) {
    if (epoch !== state.epoch) return;
    if (error instanceof RequestFailure && error.kind === "auth") { disconnect(failureMessage(error)); return; }
    const rejected = error instanceof RequestFailure && error.kind === "http" && error.status >= 400 && error.status < 500 && error.status !== 408;
    if (record) updateCommand(record, rejected ? "rejected" : "delivery_unknown", { error: failureMessage(error) });
    notice("action-error", `${failureMessage(error)}${rejected ? "" : " Delivery is unconfirmed; no automatic retry will occur."}`);
    if (error instanceof RequestFailure && error.status === 409) requireConfirmation();
    if (!rejected) {
      state.online = false;
      connection("Reconnecting", "bad");
      if (kind !== "interrupt") {
        state.drafts.delete(draftKey({ id: session.id, generation: session.generation }));
        if (revision === state.revision && ui.message.value === text) {
          ui.message.value = "";
          input.update();
          notice("draft-notice");
        }
      }
    }
  } finally {
    if (epoch === state.epoch) {
      state.sending = false;
      renderDraftIndicator(state.cards.get(session.id));
      layout.resizeComposer();
      controls();
      requestSync({ sessions: true, events: true, commands: true }, 0);
    }
  }
}

function disconnect(message = "") {
  state.epoch++;
  clearTimeout(state.timer);
  state.timer = null;
  clearTimeout(restoreTimer);
  browserConnection.stop();
  browserConnection.subscribe(null);
  for (const controller of state.controllers) controller.abort();
  state.syncController?.abort();
  state.authenticated = false;
  state.restoring = false;
  state.authBusy = false;
  state.signingOut = false;
  state.sessions = [];
  state.inventory = new SessionInventory();
  state.selection = null;
  state.revision++;
  state.online = false;
  state.authenticating = false;
  state.sending = false;
  state.syncQueued = false;
  state.manualRefresh = "";
  state.confirmation = null;
  state.drafts.clear();
  input.close();
  state.commands.clear();
  state.cards.clear();
  state.machineRows.clear();
  state.visibleMachines = SESSION_PAGE_SIZE;
  timeline.clear();
  terminal.clear();
  setPage("sessions", false);
  state.syncEvents = state.syncCommands = false;
  state.forceSessions = true;
  layout.close();
  ui.token.value = "";
  ui.message.value = "";
  ui["terminal-consent"].checked = false;
  ui["session-list"].replaceChildren();
  ui["machine-list"].replaceChildren();
  ui["command-list"].replaceChildren();
  for (const id of ["inspector-session-title", "inspector-session-status", "target-source", "target-machine", "target-path", "target-pid", "target-capability", "target-generation", "draft-notice", "event-announcement", "command-announcement"]) ui[id].textContent = "";
  ui["message-form"].removeAttribute("aria-label");
  ui["target-machine"].removeAttribute("title");
  ui["target-machine"].removeAttribute("aria-label");
  ui["machine-filter"].replaceChildren(Object.assign(node("option", "", "All machines"), { value: "all" }));
  delete ui["machine-filter"].dataset.machines;
  ui["active-filters"].hidden = true;
  for (const name of ["status", "source", "machine", "secondary"]) renderFilterScope(name);
  ui["machine-scope"].removeAttribute("title");
  ui["machine-search"].value = "";
  ui["machine-status-filter"].value = "all";
  ui["machine-matches"].textContent = "";
  ui["machine-total"].textContent = "";
  ui["clear-machine-search"].hidden = true;
  ui.app.hidden = true;
  ui["auth-screen"].hidden = false;
  ui["sidebar-toggle"].hidden = true;
  ui["delivery-panel"].hidden = true;
  ui["delivery-panel"].open = false;
  ui["inspector-toggle"].hidden = true;
  if (ui["interrupt-dialog"].open) ui["interrupt-dialog"].close();
  if (ui["inspector-dialog"].open) ui["inspector-dialog"].close();
  setSidebar(false);
  renderAuth();
  notice("auth-error", message);
  notice("action-error");
  notice("connection-notice");
  ui["signout-notice"].hidden = true;
  connection(message ? "Access required" : "Signed out", message ? "warn" : "");
  ui.token.focus();
}

function updateFilters() { state.visibleSessions = SESSION_PAGE_SIZE; renderSessions(); }
ui["auth-form"].addEventListener("submit", (event) => {
  event.preventDefault();
  void signIn();
});
ui.disconnect.addEventListener("click", () => void signOut());
ui["signout-retry"].addEventListener("click", () => void signOut());
ui.refresh.addEventListener("click", () => manualRefresh({ sessions: true, events: true, commands: true }));
ui["history-source-retry"].addEventListener("click", () => {
  timeline.retrySource();
  requestSync({ events: true }, 0);
});
ui["machine-refresh"].addEventListener("click", () => manualRefresh({ sessions: true }));
ui["session-search"].addEventListener("input", updateFilters);
ui["source-filter"].addEventListener("change", updateFilters);
ui["secondary-sources"].addEventListener("change", updateFilters);
ui["machine-filter"].addEventListener("change", updateFilters);
function clearFilters(machine = "all") {
  ui["session-search"].value = ""; ui["source-filter"].value = "all"; ui["machine-filter"].value = machine; ui["secondary-sources"].checked = false; state.status = "all"; updateFilters();
}
ui["clear-filters"].addEventListener("click", () => clearFilters());
ui["reset-filters"].addEventListener("click", () => clearFilters());
for (const [name, clear] of Object.entries({
  status: () => { state.status = "all"; },
  source: () => { ui["source-filter"].value = "all"; },
  machine: () => { ui["machine-filter"].value = "all"; },
  secondary: () => { ui["secondary-sources"].checked = false; },
})) {
  ui[`clear-${name}-filter`].addEventListener("click", () => {
    clear();
    updateFilters();
    ui["filter-toggle"].focus({ preventScroll: true });
  });
}
for (const button of ui["status-filters"].querySelectorAll("button")) button.addEventListener("click", () => { state.status = button.dataset.status; updateFilters(); });
ui["more-sessions"].addEventListener("click", () => { state.visibleSessions += SESSION_PAGE_SIZE; renderSessions(); });
ui["more-machines"].addEventListener("click", () => { state.visibleMachines += SESSION_PAGE_SIZE; renderMachines(); });
function updateMachineFilters() {
  state.visibleMachines = SESSION_PAGE_SIZE;
  renderMachines();
  ui["machines-page"].scrollTop = 0;
}
ui["machine-search"].addEventListener("input", updateMachineFilters);
ui["machine-status-filter"].addEventListener("change", updateMachineFilters);
ui["clear-machine-search"].addEventListener("click", () => {
  ui["machine-search"].value = "";
  ui["machine-status-filter"].value = "all";
  updateMachineFilters();
  ui["machine-search"].focus({ preventScroll: true });
});
const pageTabs = [...ui["workspace-tabs"].querySelectorAll("[data-page]")];
for (const tab of pageTabs) tab.addEventListener("click", () => setPage(tab.dataset.page));
ui["workspace-tabs"].addEventListener("keydown", (event) => {
  const index = pageTabs.indexOf(event.target);
  if (index < 0) return;
  const next = event.key === "ArrowRight" ? (index + 1) % pageTabs.length : event.key === "ArrowLeft" ? (index + pageTabs.length - 1) % pageTabs.length
    : event.key === "Home" ? 0 : event.key === "End" ? pageTabs.length - 1 : null;
  if (next === null) return;
  event.preventDefault();
  setPage(pageTabs[next].dataset.page);
});
ui["confirm-generation"].addEventListener("click", () => {
  if (state.selection) selectSession(state.selection.id);
});
ui["copy-session"].addEventListener("click", () => copyInspectorField("session"));
ui["copy-workspace"].addEventListener("click", () => copyInspectorField("workspace"));
ui["inspector-toggle"].addEventListener("click", openInspector);
ui["inspector-close"].addEventListener("click", () => ui["inspector-dialog"].close());
ui["inspector-dialog"].addEventListener("close", () => {
  resetInspectorCopy();
  ui["inspector-toggle"].setAttribute("aria-expanded", "false");
  if (state.authenticated) (state.page !== "sessions" ? ui[`${state.page}-tab`] : mobile.matches ? ui["workspace-menu-toggle"] : ui["inspector-toggle"]).focus();
});
ui["inspector-dialog"].addEventListener("click", (event) => {
  const bounds = ui["inspector-dialog"].getBoundingClientRect();
  if (event.target === ui["inspector-dialog"] &&
      (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)) {
    ui["inspector-dialog"].close();
  }
});
ui["inspector-dialog"].addEventListener("keydown", keepDialogFocus);
ui["interrupt-dialog"].addEventListener("keydown", keepDialogFocus);
ui["terminal-consent"].addEventListener("change", controls);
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
  ui["interrupt-target"].textContent = safe(`${session.title}\n${session.id}\nGeneration ${session.generation}`);
  ui["interrupt-dialog"].showModal();
  controls();
});
ui["cancel-interrupt"].addEventListener("click", () => ui["interrupt-dialog"].close());
ui["interrupt-dialog"].addEventListener("close", () => { state.confirmation = null; });
ui["confirm-interrupt"].addEventListener("click", () => {
  if (ui["confirm-interrupt"].disabled || !state.confirmation) return;
  const expected = state.confirmation;
  ui["interrupt-dialog"].close();
  void sendCommand("interrupt", expected);
});
ui["clear-deliveries"].addEventListener("click", () => {
  for (const [id, record] of state.commands) if (!unresolved(record)) { record.element?.remove(); state.commands.delete(id); }
  refreshDeliveryPanel();
  controls();
});
ui["sidebar-toggle"].addEventListener("click", () => {
  setSidebar(!state.sidebarOpen);
  if (state.sidebarOpen) ui["session-search"].focus({ preventScroll: true });
});
ui["user-index-toggle"].addEventListener("click", () => { layout.close(); setSidebar(false); });
ui["workspace-menu-toggle"].addEventListener("click", () => { timeline.setIndexOpen(false); setSidebar(false); });
ui.app.addEventListener("click", (event) => { if (mobile.matches && state.sidebarOpen && !event.target.closest("#session-panel")) setSidebar(false); });
mobile.addEventListener("change", () => setSidebar(state.sidebarOpen));
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented) return;
  if (event.key === "Escape" && state.sidebarOpen && mobile.matches) {
    setSidebar(false);
    ui["sidebar-toggle"].focus();
  }
  if (event.key === "Tab" && state.sidebarOpen && mobile.matches) {
    const focusable = [...ui["session-panel"].querySelectorAll("button,input,select,summary")].filter((element) => !element.disabled && element.getClientRects().length);
    if (event.shiftKey && document.activeElement === focusable[0]) { event.preventDefault(); focusable.at(-1)?.focus(); }
    else if (!event.shiftKey && document.activeElement === focusable.at(-1)) { event.preventDefault(); focusable[0]?.focus(); }
  }
  if (event.key === "/" && state.authenticated && !document.querySelector("dialog[open]") &&
      !event.target.closest("input,textarea,select,[contenteditable]")) {
    event.preventDefault();
    setPage("sessions", false);
    setSidebar(true);
    ui["session-search"].focus();
  }
});
function renderTheme() {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  ui["theme-sun"].toggleAttribute("hidden", dark);
  ui["theme-moon"].toggleAttribute("hidden", !dark);
  const label = dark ? "Switch to light theme" : "Switch to dark theme";
  ui["theme-toggle"].setAttribute("aria-label", label);
  ui["theme-toggle"].title = label;
}
ui["theme-toggle"].addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "light" : "dark";
  renderTheme();
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderTheme);
window.addEventListener("offline", () => {
  if (!state.authenticated) return;
  browserConnection.stop();
  state.online = false; connection("Offline", "bad");
  notice("connection-notice", "Browser offline. Your draft and captured history remain available; submission is disabled.");
  controls();
});
window.addEventListener("online", () => {
  if (state.authenticated) { browserConnection.start(); requestSync({ sessions: true, events: true, commands: true }, 0); }
  else { clearTimeout(restoreTimer); void restoreSession(); }
});
window.addEventListener("pagehide", () => disconnect());
window.addEventListener("pageshow", (event) => { if (event.persisted) void restoreSession(); });
ui["server-origin"].textContent = location.origin;
ui["connection-origin"].textContent = location.origin;
ui["transport-status"].textContent = location.protocol === "https:" ? "HTTPS / WSS · Encrypted in transit" : "HTTP · Not encrypted in transit";
renderTheme();
renderAuth();
void restoreSession();
