// Keep the longest run of rows still in relative order. A single status change
// can otherwise detach every button between its previous and new positions.
export function placeRows(host: HTMLElement, previous: HTMLElement[], next: HTMLElement[]) {
  if (!previous.length) {
    if (next.length) host.append(...next);
    return;
  }
  const positions = new Map(next.map((row, i) => [row, i]));
  const tails: number[] = [], predecessor: number[] = [];
  for (const row of previous) {
    if (row.parentElement !== host) continue;
    const index = positions.get(row);
    if (index === undefined) { row.remove(); continue; }
    let lo = 0, hi = tails.length;
    if (!hi || tails[hi - 1] < index) lo = hi;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (tails[mid] < index) lo = mid + 1;
      else hi = mid;
    }
    predecessor[index] = lo ? tails[lo - 1] : -1;
    tails[lo] = index;
  }
  if (tails.length === next.length) return;
  const focus = document.activeElement;
  let end = next.length;
  for (let i = tails.at(-1) ?? -1; ; i = predecessor[i]) {
    if (i + 1 < end) {
      const run = next.slice(i + 1, end);
      if (end === next.length) host.append(...run);
      else next[end].before(...run);
    }
    if (i === -1) break;
    end = i;
  }
  if (focus instanceof HTMLElement && focus !== document.activeElement && host.contains(focus)) {
    focus.focus({ preventScroll: true });
  }
}
