type Measurement = () => (() => void) | undefined;

const pending = new Set<Measurement>();
let frame = 0;

function flush() {
  frame = 0;
  const measurements = [...pending];
  pending.clear();
  // Finish all geometry reads before any formula changes the document's layout.
  const changes = measurements.map(measure => measure());
  for (const change of changes) change?.();
}

export function fitFormula(content: HTMLElement) {
  const bases = [...content.querySelectorAll<HTMLElement>(".katex-html > .katex-base")];
  let container: HTMLElement | undefined;
  let scale = 1;
  let disposed = false;
  const measure: Measurement = () => {
    if (disposed || !content.isConnected) return;
    if (!container) {
      container = content;
      while (container.parentElement && ["inline", "contents"].includes(getComputedStyle(container).display)) {
        container = container.parentElement;
      }
      observer.observe(container);
    }
    const style = getComputedStyle(container);
    const available = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const widest = Math.max(0, ...bases.map(base => base.getBoundingClientRect().width)) / scale;
    if (available <= 1 || !widest) return;
    // Keep normal line breaks; shrink only when an indivisible expression cannot fit.
    const next = Math.min(1, (available - 1) / widest);
    if (Math.abs(next - scale) < 0.001) return;
    return () => {
      if (disposed) return;
      scale = next;
      content.style.setProperty("--math-scale", String(scale));
    };
  };
  const schedule = () => {
    if (disposed) return;
    pending.add(measure);
    if (!frame) frame = requestAnimationFrame(flush);
  };
  const observer = new ResizeObserver(schedule);
  observer.observe(content);
  for (const base of bases) observer.observe(base);
  schedule();
  return () => {
    disposed = true;
    observer.disconnect();
    pending.delete(measure);
    if (!pending.size) { cancelAnimationFrame(frame); frame = 0; }
  };
}
