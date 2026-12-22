import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";

const [now, setNow] = createSignal(Date.now());
let activeSubscribers = 0;
let intervalId: ReturnType<typeof setInterval> | undefined;
let visibilityBound = false;

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && Boolean(document.hidden);
}

function stopInterval() {
  if (intervalId !== undefined) {
    clearInterval(intervalId);
    intervalId = undefined;
  }
}

function syncInterval() {
  if (activeSubscribers > 0 && !isDocumentHidden()) {
    if (intervalId === undefined) {
      intervalId = setInterval(() => setNow(Date.now()), 1000);
    }
  } else {
    stopInterval();
  }
}

function handleVisibilityChange() {
  if (isDocumentHidden()) {
    stopInterval();
  } else if (activeSubscribers > 0) {
    setNow(Date.now());
    syncInterval();
  }
}

function bindVisibility() {
  if (visibilityBound || typeof document === "undefined") return;
  document.addEventListener("visibilitychange", handleVisibilityChange);
  visibilityBound = true;
}

function unbindVisibility() {
  if (!visibilityBound || typeof document === "undefined") return;
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  visibilityBound = false;
}

function subscribe(): () => void {
  let released = false;
  activeSubscribers++;
  bindVisibility();
  if (activeSubscribers === 1) setNow(Date.now());
  syncInterval();
  return () => {
    if (released) return;
    released = true;
    activeSubscribers = Math.max(0, activeSubscribers - 1);
    if (activeSubscribers === 0) {
      stopInterval();
      unbindVisibility();
    }
  };
}

export function useSecondClock(active: () => boolean): () => number {
  const enabled = createMemo(active);
  createEffect(() => {
    if (!enabled()) return;
    const unsubscribe = subscribe();
    onCleanup(unsubscribe);
  });
  return () => enabled() ? now() : untrack(now);
}

export const useElapsedClock = useSecondClock;
