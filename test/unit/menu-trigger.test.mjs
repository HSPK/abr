import test from "node:test";
import assert from "node:assert/strict";
import { openContextMenu } from "../../web/src/shared/menu-trigger.ts";

function fixture(t, { button = false, expanded = false } = {}) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "MouseEvent");
  globalThis.MouseEvent = class extends Event {
    constructor(type, options) {
      super(type, options);
      this.clientX = options.clientX;
      this.clientY = options.clientY;
    }
  };
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "MouseEvent", descriptor);
    else delete globalThis.MouseEvent;
  });
  const events = [];
  let reads = 0;
  const anchor = {
    dataset: {},
    matches: selector => button && selector === "button",
    getAttribute: name => name === "aria-expanded" ? String(expanded) : null,
    getBoundingClientRect: () => { reads++; return { left: 18, bottom: 42 }; },
    dispatchEvent: event => { events.push(event); return true; },
  };
  return { anchor, events, reads: () => reads };
}

test("pointer-positioned menus open at the supplied point without reading layout", t => {
  const { anchor, events, reads } = fixture(t);
  openContextMenu(anchor, { x: 0, y: 125 });
  assert.equal(reads(), 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "contextmenu");
  assert.equal(events[0].clientX, 0);
  assert.equal(events[0].clientY, 125);
  assert.equal(events[0].bubbles, true);
  assert.equal(events[0].cancelable, true);
});

test("button menus still anchor below the trigger when no point is supplied", t => {
  const { anchor, events, reads } = fixture(t, { button: true });
  openContextMenu(anchor);
  assert.equal(reads(), 1);
  assert.equal(events[0].clientX, 18);
  assert.equal(events[0].clientY, 42);
  assert.equal(anchor.dataset.contextTrigger, "true");
});

test("toggling an open button menu closes it without reading layout or reopening", t => {
  const { anchor, events, reads } = fixture(t, { button: true, expanded: true });
  openContextMenu(anchor);
  assert.equal(reads(), 0);
  assert.deepEqual(events.map(event => event.type), ["abr:close-context-menu"]);
  assert.equal(events[0].bubbles, true);
});
