import { cleanText } from "./model.js";

const REFRESH_MS = 2000;

export class TerminalController {
  constructor({ ui, request, describeError }) {
    this.ui = ui;
    this.request = request;
    this.describeError = describeError;
    this.visible = false;
    this.revision = 0;
    this.session = null;
    this.view = null;
    this.available = false;
    ui["terminal-refresh"].addEventListener("click", () => void this.refresh());
  }

  active() { return this.visible && this.available && this.session && document.visibilityState === "visible"; }
  pause() {
    this.revision++;
    clearTimeout(this.timer);
    this.controller?.abort();
    this.controller = null;
    this.busy = false;
    this.render();
  }
  clear() {
    this.pause();
    this.session = this.view = null;
    this.available = false;
    this.problem = "";
    this.render();
  }
  select(session) {
    this.clear();
    this.session = { ...session };
    this.updateSession(session);
  }
  updateSession(session) {
    if (!this.session) return;
    const matched = session?.id === this.session.id && session.generation === this.session.generation;
    const available = Boolean(matched && session.connected && session.capabilities.read && session.capabilities.terminal);
    if (!matched) {
      this.view = null;
      this.problem = "The terminal binding changed. Confirm the current session before reading again.";
    } else if (!available) this.problem = session.connected ? "Terminal output is unavailable for this source." : "The terminal is offline.";
    const changed = available !== this.available;
    this.available = available;
    if (!available) this.pause();
    else if (changed) { this.problem = ""; void this.refresh(); }
    this.render();
  }
  setVisible(visible) {
    const next = Boolean(visible);
    if (next === this.visible) return;
    this.visible = next;
    if (!next) this.pause();
    else void this.refresh();
  }
  async refresh() {
    if (!this.active() || this.busy) return;
    clearTimeout(this.timer);
    const revision = ++this.revision;
    const session = this.session;
    const controller = new AbortController();
    this.controller = controller;
    this.busy = true;
    let retry = true;
    this.render();
    try {
      const result = await this.request(`/api/sessions/${encodeURIComponent(session.id)}/terminal?generation=${encodeURIComponent(session.generation)}`,
        { signal: controller.signal, timeoutMs: 15000 });
      if (revision !== this.revision) return;
      if (!result || result.sessionId !== session.id || result.generation !== session.generation ||
          typeof result.content !== "string" || result.content.length > 65536 ||
          typeof result.capturedAt !== "string" || !Number.isFinite(Date.parse(result.capturedAt)) ||
          typeof result.truncated !== "boolean") throw new Error("Invalid live terminal response");
      this.view = { content: cleanText(result.content), capturedAt: result.capturedAt, truncated: result.truncated };
      this.problem = "";
    } catch (error) {
      if (revision !== this.revision || controller.signal.aborted) return;
      const message = this.describeError(error);
      if (revision !== this.revision) return;
      this.problem = message;
      retry = error.kind === "network" || error.status === 429 || error.status >= 500;
    } finally {
      if (revision === this.revision) {
        this.controller = null;
        this.busy = false;
        this.render();
        if (retry && this.active()) this.timer = setTimeout(() => void this.refresh(), REFRESH_MS);
      }
    }
  }
  render() {
    const panel = this.ui["terminal-view"];
    panel.setAttribute("aria-busy", String(Boolean(this.busy)));
    this.ui["terminal-refresh"].disabled = !this.active() || Boolean(this.busy);
    this.ui["terminal-error"].hidden = !this.problem;
    this.ui["terminal-error"].textContent = this.problem || "";
    this.ui["terminal-status"].textContent = this.view ? `Updated ${new Date(this.view.capturedAt).toLocaleTimeString()}`
      : this.busy ? "Reading terminal…" : "";
    const content = this.ui["terminal-content"];
    const text = this.view?.content ?? "";
    if (content.textContent !== text) {
      const top = content.scrollTop;
      content.textContent = text;
      content.scrollTop = top;
    }
    this.ui["terminal-note"].hidden = !this.view?.truncated;
    this.ui["terminal-note"].textContent = this.view?.truncated ? "Terminal output was truncated at the capture limit." : "";
  }
}
