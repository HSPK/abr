export interface TapTarget {
  element: Element;
  key: string;
}

interface Tap {
  target: TapTarget;
  x: number;
  y: number;
  time: number;
}

export function createTouchDoubleTap(open: (event: PointerEvent) => void) {
  let contact: (Tap & { pointerId: number }) | undefined;
  let previous: Tap | undefined;
  const same = (left: TapTarget, right: TapTarget) => left.element === right.element && left.key === right.key;
  const distance = (tap: Tap, event: PointerEvent) => Math.hypot(event.clientX - tap.x, event.clientY - tap.y);
  const reset = () => { contact = undefined; previous = undefined; };
  return {
    reset,
    start(event: PointerEvent, target: TapTarget | undefined) {
      if (event.pointerType !== "touch" || !event.isPrimary || event.button !== 0 || !target || contact) {
        reset(); return;
      }
      contact = { target, pointerId: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp };
    },
    move(event: PointerEvent) {
      if (contact?.pointerId === event.pointerId && distance(contact, event) > 12) reset();
    },
    end(event: PointerEvent, target: TapTarget | undefined) {
      const start = contact;
      contact = undefined;
      if (!start || start.pointerId !== event.pointerId || !target || !same(start.target, target) ||
          event.timeStamp - start.time > 300 || distance(start, event) > 12) {
        previous = undefined; return;
      }
      if (previous && same(previous.target, target) && start.time - previous.time <= 350 && distance(previous, event) <= 24) {
        previous = undefined;
        event.preventDefault();
        open(event);
      } else {
        previous = { target, x: event.clientX, y: event.clientY, time: event.timeStamp };
      }
    },
  };
}
