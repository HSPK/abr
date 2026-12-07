// All visible file surfaces share one clock. A quiet resource backs off independently.
export const fileRefreshInterval = 15_000;
interface Watch {
  due: number; backoff: number; last: number; pending: boolean;
  interval(): number;
  read(): Promise<boolean | void | undefined>;
}
const watches = new Set<Watch>();
let timer: ReturnType<typeof setTimeout> | undefined;

function schedule() {
  clearTimeout(timer);
  if (document.hidden) return;
  let due = Infinity;
  for (const watch of watches) if (!watch.pending) due = Math.min(due, watch.due);
  if (Number.isFinite(due)) timer = setTimeout(tick, Math.max(0, due - Date.now()));
}
function tick() {
  if (!document.hidden) for (const watch of watches) {
    if (watch.pending || watch.due > Date.now()) continue;
    watch.pending = true;
    watch.last = Date.now();
    void watch.read().then(changed => {
      watch.backoff = changed ? 1 : Math.min(4, watch.backoff * 2);
    }).finally(() => {
      watch.pending = false; watch.due = Date.now() + watch.interval() * watch.backoff;
      schedule();
    });
  }
  schedule();
}
function wake() {
  if (!document.hidden) for (const watch of watches) {
    if (!watch.pending && Date.now() - watch.last >= 2000) watch.due = Date.now();
  }
  schedule();
}
export function watchFileResource(read: Watch["read"], immediate = false, interval = () => fileRefreshInterval) {
  const now = Date.now();
  const watch = { read, interval, due: now + (immediate ? 0 : interval()), backoff: 1, last: now, pending: false };
  if (!watches.size) {
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
  }
  watches.add(watch); schedule();
  return () => {
    watches.delete(watch);
    if (!watches.size) {
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    }
    schedule();
  };
}
