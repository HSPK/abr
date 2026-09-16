import test from "node:test";
import assert from "node:assert/strict";
import { TerminalController } from "../../web/terminal.js";

const session = (id, generation = "g") => ({ id, generation, connected: true, capabilities: { read: true, terminal: true } });
const result = (target, content) => ({ sessionId: target.id, generation: target.generation, capturedAt: "2026-01-01T00:00:00Z", content, truncated: false });
const settle = async () => { await Promise.resolve(); await Promise.resolve(); };

function fixture(context, request) {
  const previous = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const ids = ["terminal-view", "terminal-refresh", "terminal-error", "terminal-status", "terminal-content", "terminal-note"];
  const ui = Object.fromEntries(ids.map((id) => [id, Object.assign(new EventTarget(), { textContent: "", scrollTop: 0, setAttribute() {} })]));
  const controller = new TerminalController({ ui, request, describeError: (error) => error.message });
  context.after(() => {
    controller.clear();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  return { controller, ui };
}

test("terminal reads run only while viewed and stop when the page or document is hidden", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const target = session("terminal");
  const { controller, ui } = fixture(context, async () => { reads++; return result(target, "\x1b[31mCurrent output\x1b[0m"); });
  controller.select(target);
  assert.equal(reads, 0);
  controller.setVisible(true);
  await settle();
  assert.equal(ui["terminal-content"].textContent, "Current output");
  context.mock.timers.tick(2000);
  await settle();
  assert.equal(reads, 2);
  controller.setVisible(false);
  context.mock.timers.tick(10000);
  assert.equal(reads, 2);
  controller.setVisible(true);
  await settle();
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  context.mock.timers.tick(10000);
  assert.equal(reads, 3);
  controller.clear();
  assert.equal(ui["terminal-content"].textContent, "");
});

test("late reads cannot cross terminal selections and a new generation invalidates cached text", async (context) => {
  const pending = [];
  const { controller, ui } = fixture(context, (path, options) => new Promise((resolve) => pending.push({ path, options, resolve })));
  const first = session("first"), second = session("second");
  controller.select(first); controller.setVisible(true);
  controller.select(second);
  assert.equal(pending[0].options.signal.aborted, true);
  pending[1].resolve(result(second, "Second terminal"));
  await settle();
  pending[0].resolve(result(first, "Stale first terminal"));
  await settle();
  assert.equal(ui["terminal-content"].textContent, "Second terminal");
  controller.updateSession(session("second", "new-generation"));
  assert.equal(ui["terminal-content"].textContent, "");
  assert.equal(ui["terminal-refresh"].disabled, true);
  assert.equal(pending.length, 2);
});

test("permanent read errors wait for an explicit retry instead of polling indefinitely", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const target = session("terminal");
  let reads = 0;
  const { controller, ui } = fixture(context, async () => {
    if (++reads === 1) throw Object.assign(new Error("Read not permitted"), { kind: "http", status: 403 });
    return result(target, "Recovered view");
  });
  controller.select(target); controller.setVisible(true);
  await settle();
  assert.equal(ui["terminal-error"].textContent, "Read not permitted");
  context.mock.timers.tick(10000);
  assert.equal(reads, 1);
  ui["terminal-refresh"].dispatchEvent(new Event("click"));
  await settle();
  assert.equal(ui["terminal-content"].textContent, "Recovered view");
  assert.equal(ui["terminal-error"].hidden, true);
});
