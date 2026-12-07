import type { OrderedWindow } from "./state.ts";

export function historyEdgeDistance(height: number, readAhead = 0) {
  return Math.max(240, height * .75, Math.min(height * 4, readAhead));
}

export function needsHistoryHeadroom(totalHeight: number, viewportHeight: number) {
  return totalHeight < viewportHeight * 3;
}

export function canFillHistory(window: Pick<OrderedWindow, "entries" | "limit" | "weight" | "maxWeight">) {
  return window.entries.length < window.limit && window.weight < window.maxWeight * .9;
}
