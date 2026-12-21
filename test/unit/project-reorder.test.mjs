import assert from "node:assert/strict";
import test from "node:test";
import { startProjectDrag, startSessionDrag } from "../../web/src/features/sessions/project-reorder.ts";

function fixture(context, { pointerType = "touch", project = false, vibrateThrows = false } = {}) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const classes = new Set(), dragging = [], completed = [], haptics = [], listeners = new Map();
  let order = ["a", "b", "c"], savedOrder = [...order], suppressed = 0;
  class Element extends EventTarget {
    style = { transition: "", transform: "" };
    isConnected = true;
    offsetHeight = 36;
    constructor(id) { super(); this.id = id; this.dataset = { sessionKey: id, projectKey: id }; }
    get offsetTop() { return order.indexOf(this.id) * 38; }
    closest(selector) { return selector === (project ? "[data-project-key]" : "[data-session-key]") ? this : null; }
    querySelector() { return { offsetHeight: 36 }; }
    getBoundingClientRect() {
      const dy = Number(this.style.transform.match(/translate3d\(0, ([\d.-]+)px/)?.[1] ?? 0);
      return { top: 100 + this.offsetTop + dy, height: 36 };
    }
  }
  const elements = new Map(order.map(id => [id, new Element(id)]));
  const container = {
    isConnected: true,
    closest: () => null,
    getBoundingClientRect: () => ({ top: 100, bottom: 100 + (order.length - 1) * 38 + 36 }),
    querySelectorAll: () => order.map(id => elements.get(id)),
  };
  for (const element of elements.values()) element.parentElement = container;
  const window = {
    setTimeout: (...args) => setTimeout(...args), clearTimeout: id => clearTimeout(id),
    addEventListener(type, callback, options) {
      if (!listeners.has(type)) listeners.set(type, new Map());
      listeners.get(type).set(callback, options);
    },
    removeEventListener(type, callback) {
      listeners.get(type)?.delete(callback);
      if (!listeners.get(type)?.size) listeners.delete(type);
    },
  };
  const globals = {
    Element, window, CSS: { escape: value => value }, matchMedia: () => ({ matches: false }),
    document: { body: { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } } },
    navigator: { vibrate(value) { haptics.push(value); if (vibrateThrows) throw new Error("Unavailable"); } },
  };
  const originals = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const send = (type, fields = {}) => {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, { pointerId: 1, clientX: 20, clientY: 118, ...fields });
    for (const callback of [...(listeners.get(type)?.keys() ?? [])]) callback(event);
    return event;
  };
  context.after(() => {
    send("blur");
    context.mock.timers.tick(1000);
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const options = {
    event: { pointerType, pointerId: 1, button: 0, isPrimary: true, clientX: 20, clientY: 118,
      target: elements.get("a"), currentTarget: elements.get("a") },
    id: "a", list: container, container,
    getVisibleIds: () => order, getBucketIds: () => order.filter(id => id !== "c"),
    getSavedOrder: () => savedOrder,
    onOrderChange: next => {
      savedOrder = next;
      order = project ? next : [...next.filter(id => id !== "c"), "c"];
    },
    onComplete: changed => completed.push(changed), onDraggingChange: id => dragging.push(id),
    onSuppressClick: () => suppressed++,
  };
  (project ? startProjectDrag : startSessionDrag)(options);
  return { send, classes, dragging, completed, haptics, listeners, elements, container,
    tick: ms => context.mock.timers.tick(ms), order: () => order, suppressed: () => suppressed };
}

test("touch hold activates haptics and live bucket-clamped reorder without blocking a pending touch", context => {
  const f = fixture(context);
  assert.equal(f.send("touchmove").defaultPrevented, false);
  assert.equal(f.send("pointermove", { clientY: 126 }).defaultPrevented, false);
  f.tick(319);
  assert.deepEqual(f.dragging, []);
  f.tick(1);
  assert.deepEqual(f.dragging, ["a"]);
  assert.deepEqual(f.haptics, [10]);
  assert.ok(f.classes.has("is-reordering-projects"));
  assert.deepEqual([...f.listeners.get("touchmove").values()], [{ capture: true, passive: false }]);
  assert.equal(f.send("touchmove").defaultPrevented, true);
  assert.equal(f.send("contextmenu").defaultPrevented, true);
  f.send("pointermove", { pointerId: 2, clientY: 300 });
  assert.deepEqual(f.order(), ["a", "b", "c"]);
  f.send("pointermove", { clientY: 300 });
  assert.deepEqual(f.order(), ["b", "a", "c"]);
  assert.match(f.elements.get("a").style.transform, /translate3d\(0, 0px, 0\)/);
  assert.match(f.elements.get("b").style.transition, /transform 200ms/);
  f.send("pointerup");
  assert.deepEqual(f.completed, [true]);
  assert.equal(f.suppressed(), 1);
  assert.equal(f.classes.size, 0);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.send("touchmove").defaultPrevented, false);
});

for (const fields of [{ clientY: 127 }, { clientX: 29 }, { clientX: 26, clientY: 124 }]) {
  test(`scrolling beyond the touch slop cancels the hold natively: ${JSON.stringify(fields)}`, context => {
    const f = fixture(context);
    assert.equal(f.send("pointermove", fields).defaultPrevented, false);
    assert.equal(f.listeners.size, 0);
    f.tick(500);
    assert.deepEqual(f.dragging, []);
    assert.deepEqual(f.haptics, []);
    assert.equal(f.send("touchmove").defaultPrevented, false);
    assert.equal(f.suppressed(), 0);
  });
}

for (const type of ["pointerup", "pointercancel", "blur"]) {
  test(`${type} before activation clears the touch hold`, context => {
    const f = fixture(context);
    f.tick(100);
    f.send(type);
    f.tick(500);
    assert.deepEqual(f.dragging, []);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.classes.size, 0);
  });
}

for (const type of ["pointercancel", "blur", "keydown"]) {
  test(`${type} rolls back an active touch drag and removes touch listeners before settling`, context => {
    const f = fixture(context, { vibrateThrows: true });
    f.tick(320);
    f.send("pointermove", { clientY: 170 });
    assert.deepEqual(f.order(), ["b", "a", "c"]);
    f.send(type, { key: "Escape" });
    assert.deepEqual(f.order(), ["a", "b", "c"]);
    assert.deepEqual(f.completed, [false]);
    assert.equal(f.classes.size, 0);
    assert.equal(f.listeners.size, 0);
    assert.match(f.elements.get("a").style.transition, /transform 160ms/);
    f.tick(300);
    assert.deepEqual(f.dragging, ["a", null]);
    assert.equal(f.elements.get("a").style.transform, "");
    assert.equal(f.send("touchmove").defaultPrevented, false);
  });
}

test("mouse keeps its immediate four-pixel activation without touch listeners", context => {
  const f = fixture(context, { pointerType: "mouse" });
  f.send("pointermove", { clientY: 121 });
  assert.deepEqual(f.dragging, []);
  f.send("pointermove", { clientY: 122 });
  assert.deepEqual(f.dragging, ["a"]);
  assert.equal(f.listeners.has("touchmove"), false);
  assert.deepEqual(f.haptics, []);
  f.send("pointerup");
  assert.equal(f.listeners.size, 0);
});

test("a pen requires a deliberate hold before reordering", context => {
  const f = fixture(context, { pointerType: "pen" });
  f.send("pointermove", { clientY: 122 });
  assert.deepEqual(f.dragging, []);
  f.tick(320);
  assert.deepEqual(f.dragging, ["a"]);
  f.send("pointerup");
  assert.equal(f.listeners.size, 0);
});

test("project headers use the same touch hold and can move across the entire project list", context => {
  const f = fixture(context, { project: true });
  f.tick(320);
  f.send("pointermove", { clientY: 220 });
  assert.deepEqual(f.order(), ["b", "c", "a"]);
  f.send("pointerup");
  f.tick(300);
  assert.deepEqual(f.completed, [true]);
  assert.deepEqual(f.dragging, ["a", null]);
});

test("a removed row cannot activate a stale touch hold", context => {
  const f = fixture(context);
  f.elements.get("a").isConnected = false;
  f.tick(320);
  assert.deepEqual(f.dragging, []);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.classes.size, 0);
});
