import { createTerminalDisplay } from "./terminal-runtime.ts";
import "@xterm/xterm/css/xterm.css";
import "./terminal-surface.css";

let display: Awaited<ReturnType<typeof createTerminalDisplay>>;
let initialized = false, disposed = false, active = true;
let size = "", resizeTimer: ReturnType<typeof setTimeout> | undefined;
const host = document.getElementById("terminal-root")!;
const post = (message: object) => window.parent.postMessage({ channel: "abr-terminal", ...message }, location.origin);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";
const count = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
function fit() {
  if (!display || !active || !host.clientWidth || !host.clientHeight) return;
  display.fit.fit();
  const cols = Math.max(2, Math.min(400, display.terminal.cols)), rows = Math.max(1, Math.min(200, display.terminal.rows));
  if (cols !== display.terminal.cols || rows !== display.terminal.rows) display.terminal.resize(cols, rows);
  const next = `${cols}:${rows}`;
  if (next !== size) { size = next; post({ type: "resize", cols, rows }); }
}
async function configure(message: Record<string, unknown>) {
  if (initialized || !count(message.fontSize, 8, 32) || typeof message.preferWebgl !== "boolean") return;
  initialized = true; active = message.active === true;
  try {
    display = await createTerminalDisplay(host, message.fontSize, message.preferWebgl, () => disposed, uri => post({ type: "link", uri }));
    if (!display) return;
    const { terminal, search } = display;
    terminal.onData(data => { if (active) post({ type: "input", data, binary: false }); });
    terminal.onBinary(data => { if (active) post({ type: "input", data, binary: true }); });
    terminal.onSelectionChange(() => post({ type: "selection-state", selected: terminal.hasSelection() }));
    search.onDidChangeResults(result => post({ type: "results", index: result.resultIndex, count: result.resultCount }));
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type !== "keydown" || !(event.ctrlKey || event.metaKey) || !event.shiftKey) return true;
      if (event.key.toLowerCase() === "f") { event.preventDefault(); post({ type: "find" }); return false; }
      if (event.key.toLowerCase() === "c" && terminal.hasSelection()) { event.preventDefault(); copy(); return false; }
      return true;
    });
    fit();
    post({ type: "ready", cols: terminal.cols, rows: terminal.rows });
  } catch { post({ type: "error", message: "Terminal renderer could not be initialized." }); }
}
function copy() {
  const text = display?.terminal.getSelection() ?? "";
  if (text.length > 1024 * 1024) { post({ type: "error", message: "Selection is too large to copy at once." }); return; }
  if (text) post({ type: "selection", text });
}
window.addEventListener("message", event => {
  if (event.source !== window.parent || event.origin !== location.origin || !record(event.data) || event.data.channel !== "abr-terminal") return;
  const message = event.data;
  if (message.type === "configure") { void configure(message); return; }
  if (message.type === "active" && typeof message.active === "boolean" && count(message.revision, 0, Number.MAX_SAFE_INTEGER)) {
    active = message.active;
    if (display) display.terminal.options.disableStdin = !active;
    if (active) fit();
    post({ type: "active", active, revision: message.revision });
    return;
  }
  if (!display) return;
  const { terminal, search } = display;
  if (message.type === "write" && count(message.id, 0, Number.MAX_SAFE_INTEGER) && typeof message.data === "string" && message.data.length <= 8192) {
    terminal.write(message.data, () => post({ type: "written", id: message.id }));
  } else if (message.type === "reset" && count(message.cols, 2, 400) && count(message.rows, 1, 200)) {
    terminal.reset(); terminal.resize(message.cols, message.rows);
  } else if (message.type === "fit") fit();
  else if (message.type === "focus" && active) terminal.focus();
  else if (message.type === "font" && count(message.fontSize, 8, 32)) { terminal.options.fontSize = message.fontSize; fit(); }
  else if (message.type === "copy") copy();
  else if (message.type === "find" && typeof message.query === "string" && message.query.length <= 256) {
    const options = { incremental: message.incremental === true, decorations: {
      matchBackground: "#394253", matchBorder: "#59667d", matchOverviewRuler: "#59667d",
      activeMatchBackground: "#665a34", activeMatchBorder: "#b9a268", activeMatchColorOverviewRuler: "#b9a268",
    } };
    if (message.previous === true) search.findPrevious(message.query, options); else search.findNext(message.query, options);
  } else if (message.type === "clear-find") { search.findNext(""); search.clearDecorations(); }
});
const observer = new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(fit, 60); });
observer.observe(host);
window.addEventListener("pagehide", () => { disposed = true; observer.disconnect(); clearTimeout(resizeTimer); display?.terminal.dispose(); });
post({ type: "loaded" });
