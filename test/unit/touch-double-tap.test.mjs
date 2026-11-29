import test from "node:test";
import assert from "node:assert/strict";
import { createTouchDoubleTap } from "../../web/src/shared/touch-double-tap.ts";

function fixture() {
  const opened = [], target = { element: {}, key: "message-a" };
  const gesture = createTouchDoubleTap(event => opened.push(event));
  const event = (timeStamp, extra = {}) => ({
    pointerType: "touch", isPrimary: true, button: 0, pointerId: 1,
    clientX: 20, clientY: 30, timeStamp, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; }, ...extra,
  });
  const tap = (time, selected = target, extra = {}) => {
    const down = event(time, extra), up = event(time + 30, extra);
    gesture.start(down, selected); gesture.end(up, selected);
    return { down, up };
  };
  return { gesture, event, tap, opened, target };
}

test("two nearby touch taps open once without cancelling a single tap or pointer down", () => {
  const { tap, opened } = fixture();
  const first = tap(0);
  assert.equal(opened.length, 0);
  assert.equal(first.down.defaultPrevented, false);
  assert.equal(first.up.defaultPrevented, false);
  const second = tap(120);
  assert.equal(opened.length, 1);
  assert.equal(second.down.defaultPrevented, false);
  assert.equal(second.up.defaultPrevented, true);
  tap(240);
  assert.equal(opened.length, 1, "A third tap is not a second double tap");
});

test("long press, drag, cancellation and multiple fingers cannot become a double tap", () => {
  for (const kind of ["hold", "drag", "cancel", "multi-touch"]) {
    const { gesture, event, tap, target, opened } = fixture();
    gesture.start(event(0), target);
    if (kind === "drag") gesture.move(event(50, { clientX: 80 }));
    if (kind === "cancel") gesture.reset();
    if (kind === "multi-touch") gesture.start(event(10, { pointerId: 2, isPrimary: false }), target);
    const end = event(kind === "hold" ? 800 : 100);
    gesture.end(end, target);
    tap(end.timeStamp + 80);
    assert.equal(opened.length, 0, kind);
    assert.equal(end.defaultPrevented, false, "Native long-press and scrolling must not be prevented");
  }
});

test("double taps cannot span controls, messages, recycled rows, long pauses or distant points", () => {
  for (const kind of ["control", "message", "recycled", "pause", "distance"]) {
    const { tap, target, opened } = fixture();
    tap(0);
    if (kind === "control") tap(100, null);
    else if (kind === "message") tap(100, { element: {}, key: target.key });
    else if (kind === "recycled") tap(100, { ...target, key: "message-b" });
    else if (kind === "pause") tap(800);
    else tap(100, target, { clientX: 120 });
    assert.equal(opened.length, 0, kind);
  }
});

test("mouse and pen retain their native double-click behavior", () => {
  for (const pointerType of ["mouse", "pen"]) {
    const { tap, target, opened } = fixture();
    tap(0, target, { pointerType });
    const second = tap(100, target, { pointerType });
    assert.equal(opened.length, 0);
    assert.equal(second.up.defaultPrevented, false);
  }
});
