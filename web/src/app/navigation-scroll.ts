function scrollport(event: Event) {
  return event.target instanceof Element
    ? event.target.closest<HTMLElement>(".navigation-group[data-chain] :is(.registry-scroll, .active-filters)") : null;
}

function remaining(list: HTMLElement, delta: number, top = list.scrollTop) {
  const distance = delta > 0 ? list.scrollHeight - list.clientHeight - top : top;
  return distance > 0.5 ? distance : 0;
}

// Native chaining picks a scrollport at gesture start. Once latched to a list,
// Chromium drops the rest of that gesture at the edge, even with overscroll:auto.
export function chainNavigationScroll(navigation: HTMLElement) {
  const controller = new AbortController();
  const { signal } = controller;
  // A passive wheel can arrive after the compositor moved the list but before
  // its scroll event. Keep the previous offset to recover just the unused delta.
  const offsets = new WeakMap<HTMLElement, number>();
  for (const list of navigation.querySelectorAll<HTMLElement>(".registry-scroll, .active-filters")) {
    offsets.set(list, list.scrollTop);
  }
  let wheelList: HTMLElement | null = null;
  let pending: { delta: number; outer: number } | undefined;
  const transfer = () => {
    if (!wheelList || !pending || remaining(wheelList, pending.delta)) return;
    if (navigation.scrollTop === pending.outer) navigation.scrollTop += pending.delta;
    pending = undefined;
  };
  navigation.addEventListener("scroll", event => {
    if (event.target instanceof HTMLElement) offsets.set(event.target, event.target.scrollTop);
    if (event.target === wheelList) transfer();
  }, { capture: true, passive: true, signal });
  navigation.addEventListener("scrollend", event => {
    if (event.target === wheelList) { wheelList = null; pending = undefined; }
  }, { capture: true, signal });
  navigation.addEventListener("wheel", event => {
    pending = undefined;
    if (event.defaultPrevented || event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const list = scrollport(event);
    if (!list) return;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? list.clientHeight
      : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? parseFloat(getComputedStyle(list).lineHeight) : 1;
    const delta = event.deltaY * unit;
    const available = remaining(list, delta, offsets.get(list));
    if (available) wheelList = list;
    if (wheelList !== list || Math.abs(delta) <= available || !remaining(navigation, delta)) return;
    // If the compositor hasn't committed yet, finish on the actual list scroll.
    pending = { delta: delta - Math.sign(delta) * available, outer: offsets.get(navigation) ?? navigation.scrollTop };
    transfer();
  }, { passive: true, signal });

  // Never cancel a pan or drive the list ourselves: keep native momentum and
  // leave gestures which started at the edge to the browser.
  let pan: { list: HTMLElement; y: number; start: number; outer: number } | undefined;
  navigation.addEventListener("touchstart", event => {
    const list = event.touches.length === 1 && scrollport(event);
    pan = list
      ? { list, y: event.touches[0].clientY, start: list.scrollTop, outer: navigation.scrollTop } : undefined;
  }, { passive: true, signal });
  navigation.addEventListener("touchmove", event => {
    if (!pan) return;
    if (event.defaultPrevented || event.touches.length !== 1 || navigation.scrollTop !== pan.outer) {
      pan = undefined;
      return;
    }
    const delta = pan.y - event.touches[0].clientY;
    pan.y = event.touches[0].clientY;
    if (pan.list.scrollTop === pan.start || remaining(pan.list, delta) || !remaining(navigation, delta)) return;
    navigation.scrollTop += delta;
    pan.outer = navigation.scrollTop;
  }, { passive: true, signal });
  const end = () => { pan = undefined; };
  navigation.addEventListener("touchend", end, { signal });
  navigation.addEventListener("touchcancel", end, { signal });
  return () => controller.abort();
}
