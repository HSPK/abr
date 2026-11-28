import test from "node:test";
import assert from "node:assert/strict";
import { fitFormula } from "../../web/src/features/timeline/math-layout.ts";

function fixture(context) {
  const frames = new Map(), observers = [], operations = [], disposers = [];
  let nextFrame = 0;
  const globals = {
    requestAnimationFrame(callback) { const id = ++nextFrame; frames.set(id, callback); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    getComputedStyle(element) {
      operations.push({ kind: "r", id: element.id });
      return { display: element.display, paddingLeft: "0px", paddingRight: "0px" };
    },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); observers.push(this); }
      observe(element) { this.targets.add(element); }
      disconnect() { this.targets.clear(); }
      resize() { if (this.targets.size) this.callback(); }
    },
  };
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  context.after(() => {
    for (const dispose of disposers) dispose();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return {
    frames, observers, operations,
    flush() {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback();
    },
    formula(id, connected = true) {
      const container = { id, display: "block", clientWidth: 201 };
      let scale = 1;
      const base = { getBoundingClientRect() { operations.push({ kind: "r", id }); return { width: 400 * scale }; } };
      const content = { id, display: "inline", parentElement: container, isConnected: connected,
        querySelectorAll: () => [base],
        style: { setProperty(name, value) { operations.push({ kind: "w", id }); scale = Number(value); } },
      };
      const dispose = fitFormula(content);
      disposers.push(dispose);
      return { container, content, dispose, scale: () => scale };
    },
  };
}

test("formula mounts and resize bursts share a frame with every measurement before any style write", context => {
  const f = fixture(context), formulas = Array.from({ length: 16 }, (_, id) => f.formula(id));
  assert.equal(f.frames.size, 1);
  assert.deepEqual(f.operations, [], "Mounting formulas must not synchronously flush styles");
  f.flush();
  assert.match(f.operations.map(op => op.kind).join(""), /^r+w+$/);
  assert.ok(formulas.every(formula => formula.scale() === 0.5));

  f.operations.length = 0;
  for (const formula of formulas) formula.container.clientWidth = 401;
  for (let i = 0; i < 3; i++) for (const observer of f.observers) observer.resize();
  assert.equal(f.frames.size, 1);
  f.flush();
  assert.match(f.operations.map(op => op.kind).join(""), /^r+w+$/);
  assert.ok(formulas.every(formula => formula.scale() === 1), "Widening restores each formula's natural size");
});

test("disposing a queued formula leaves other formulas scheduled and disposing all cancels the frame", context => {
  const f = fixture(context), removed = f.formula("removed"), remaining = f.formula("remaining");
  removed.dispose();
  assert.equal(f.frames.size, 1);
  f.flush();
  assert.ok(f.operations.every(op => op.id === "remaining"));
  assert.equal(remaining.scale(), 0.5);

  f.observers.forEach(observer => observer.resize());
  assert.equal(f.frames.size, 1);
  remaining.dispose();
  assert.equal(f.frames.size, 0);
  assert.ok(f.observers.every(observer => observer.targets.size === 0));
});

test("detached formulas wait for attachment and hidden containers fit when they become measurable", context => {
  const f = fixture(context), formula = f.formula("delayed", false);
  f.flush();
  assert.deepEqual(f.operations, []);
  formula.content.isConnected = true;
  formula.container.clientWidth = 0;
  f.observers.forEach(observer => observer.resize());
  f.flush();
  assert.equal(formula.scale(), 1);
  formula.container.clientWidth = 101;
  f.observers.forEach(observer => observer.resize());
  f.flush();
  assert.equal(formula.scale(), 0.25);
});
