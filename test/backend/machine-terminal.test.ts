import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import headless from "@xterm/headless";
import type { IPty } from "node-pty";
import { MachineTerminal } from "../../dist/workspace/machine-terminal.js";
import type { TerminalEvent } from "../../dist/protocol/machine-terminal-protocol.js";

class PtyFixture {
  cols = 80; rows = 24; paused = false; pauses = 0; resumes = 0;
  data: (data: string) => void = () => {};
  onData(callback: (data: string) => void) { this.data = callback; return { dispose() {} }; }
  onExit() { return { dispose() {} }; }
  write() {}
  pause() { this.paused = true; this.pauses++; }
  resume() { this.paused = false; this.resumes++; }
  resize(cols: number, rows: number) { this.cols = cols; this.rows = rows; }
  kill() {}
}
async function until(condition: () => boolean) {
  for (let count = 0; count < 250 && !condition(); count++) await delay(10);
  assert.ok(condition(), "Terminal condition did not settle");
}

test("slow terminal consumers pause PTY production and acknowledgements release bounded output credit", async context => {
  const pty = new PtyFixture(), events: TerminalEvent[] = [];
  const terminal = new MachineTerminal(pty as unknown as IPty, "/fixture", "fixture");
  context.after(() => terminal.close());
  const channel = terminal.attach(event => { events.push(event); return true; }, 80, 24, () => {});
  await until(() => events.some(event => event.type === "ready"));
  for (let count = 0; count < 20 && !pty.paused; count++) { pty.data("x".repeat(32768)); await delay(5); }
  await until(() => pty.paused);
  const before = events.filter(event => event.type === "data").reduce((sum, event) => sum + event.data.length, 0);
  assert.ok(before <= 32768, "unacknowledged network output stays inside the credit window");
  assert.ok(pty.pauses > 0);
  for (let count = 0; count < 30 && pty.paused; count++) {
    const data = events.filter(event => event.type === "data").at(-1);
    if (data) channel.control({ type: "ack", cursor: data.cursor });
    await delay(5);
  }
  assert.equal(pty.paused, false);
  assert.ok(pty.resumes > 0);
  assert.throws(() => channel.control({ type: "ack", cursor: 999999999 }), /Invalid terminal output acknowledgement/);
  channel.close();
  assert.equal(pty.paused, false, "detaching a viewer does not leave a background shell paused");
});

test("terminal restoration preserves alternate screen and the normal screen underneath it", async context => {
  const pty = new PtyFixture();
  const terminal = new MachineTerminal(pty as unknown as IPty, "/fixture", "fixture");
  const restored = new headless.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  context.after(() => { terminal.close(); restored.dispose(); });
  pty.data("normal-screen\x1b[?1049h\x1b[2J\x1b[Hfullscreen-view");
  let snapshot = "", ready = false;
  const channel = terminal.attach(event => {
    if (event.type === "data") {
      snapshot += event.data;
      queueMicrotask(() => channel.control({ type: "ack", cursor: event.cursor }));
    }
    if (event.type === "ready") ready = true;
    return true;
  }, 80, 24, () => {});
  await until(() => ready);
  await new Promise<void>(resolve => restored.write(snapshot, resolve));
  assert.equal(restored.buffer.active.type, "alternate");
  assert.match(restored.buffer.active.getLine(0)!.translateToString(true), /fullscreen-view/);
  await new Promise<void>(resolve => restored.write("\x1b[?1049l", resolve));
  assert.equal(restored.buffer.active.type, "normal");
  assert.match(restored.buffer.active.getLine(0)!.translateToString(true), /normal-screen/);
});
