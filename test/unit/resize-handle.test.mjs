import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ResizeHandle } from "../../web/src/shared/resize.ts";

const classes = new Set(), frames = new Map(), handles = [];
let nextFrame = 0;
globalThis.document = { documentElement: { classList: {
  toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
} } };
globalThis.requestAnimationFrame = callback => { frames.set(++nextFrame, callback); return nextFrame; };
globalThis.cancelAnimationFrame = id => frames.delete(id);
afterEach(() => { for (const handle of handles.splice(0)) handle.dispose(); assert.equal(frames.size, 0); assert.equal(classes.size, 0); });

function mount(direction, shiftStep) {
  const grip = new EventTarget(), captured = new Set(), attributes = new Set(), changes = [];
  let size = 300, preferred = null;
  Object.assign(grip, {
    setPointerCapture(id) { captured.add(id); }, hasPointerCapture(id) { return captured.has(id); },
    releasePointerCapture(id) { captured.delete(id); }, focus() {},
    toggleAttribute(name, enabled) { if (enabled) attributes.add(name); else attributes.delete(name); },
  });
  const options = {
    direction, shiftStep, size: () => size, preferred: () => preferred, limits: () => ({ min: 220, max: 480 }),
    change(value) { changes.push(value); preferred = value; size = value ?? 300; },
  };
  const handle = new ResizeHandle(grip, options);
  handles.push(handle);
  const send = (type, fields = {}) => {
    const event = new Event(type, { cancelable: true });
    Object.assign(event, { pointerId: 1, isPrimary: true, button: 0, clientX: 100, clientY: 100, ...fields });
    grip.dispatchEvent(event);
    return event;
  };
  return { handle, options, changes, captured, attributes, send, size: () => size };
}

test("resize moves coalesce per frame and commit the matching pointer's final coordinates", () => {
  const { send, size, changes } = mount("left");
  send("pointerdown");
  send("pointermove", { clientX: 80 });
  send("pointermove", { clientX: 40 });
  send("pointerdown", { pointerId: 2 });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) send(type, { pointerId: 2 });
  assert.equal(frames.size, 1);
  assert.deepEqual(changes, []);
  for (const [id, callback] of frames) { frames.delete(id); callback(); }
  assert.equal(size(), 360);
  send("pointerup", { clientX: 20 });
  assert.equal(size(), 380);
  assert.equal(frames.size, 0);
});

test("cancellation restores nullable preferences, clears pending work and isolates concurrent handles", () => {
  const first = mount("right"), second = mount("up");
  first.send("pointerdown");
  second.send("pointerdown", { pointerId: 2 });
  first.send("pointermove", { clientX: 150 });
  first.handle.dispose();
  assert.deepEqual(first.changes, [null]);
  assert.equal(first.captured.size, 0);
  assert.equal(first.attributes.size, 0);
  assert.ok(second.attributes.has("data-resizing"));
  assert.ok(classes.has("pane-resizing"));
  assert.ok(classes.has("pane-resizing-y"));
  first.send("keydown", { key: "End" });
  assert.deepEqual(first.changes, [null]);
  second.send("pointermove", { pointerId: 2, clientY: 40 });
  const escape = second.send("keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true);
  assert.deepEqual(second.changes, [null]);
  assert.equal(frames.size, 0);
  assert.equal(classes.size, 0);
  assert.equal(second.attributes.size, 0);
});

for (const [direction, key, step] of [["right", "ArrowRight", 50], ["left", "ArrowLeft", 50], ["up", "ArrowUp", 40], ["down", "ArrowDown", 50]]) {
  test(`resize ${direction} preserves keyboard steps, live bounds, reset and disabled behavior`, () => {
    const { send, size, options, changes } = mount(direction, step);
    assert.equal(send("keydown", { key, shiftKey: true }).defaultPrevented, true);
    assert.equal(size(), 300 + step);
    options.limits = () => ({ min: 240, max: 350.5 });
    send("keydown", { key: "End" });
    assert.equal(size(), 350.5);
    send("keydown", { key: "Home" });
    assert.equal(size(), 240);
    send("keydown", { key: "Enter" });
    assert.equal(size(), 300);
    options.disabled = true;
    send("pointerdown");
    send("keydown", { key });
    send("dblclick");
    assert.equal(changes.length, 4);
    assert.equal(send("keydown", { key: "Escape" }).defaultPrevented, false);
  });
}
