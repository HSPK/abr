import { createSignal, onCleanup, Show } from "solid-js";
import { Icon } from "../../components/index.ts";
import { openContextMenu } from "../../shared/menu-trigger.ts";
import { renderFormula } from "./math-render.ts";
import { fitFormula } from "./math-layout.ts";
import { FormulaCache, mountFormula, sanitizeFormula, type FormulaTemplate } from "./math-cache.ts";
import type { Formula, FormulaFormat } from "./math-syntax.ts";
import "katex/dist/katex.min.css";
import "./math.css";

const formulas = new WeakMap<Element, Formula>();
export function formulaFor(target: Element | null) {
  const element = target?.closest(".math-formula");
  return element ? formulas.get(element) : undefined;
}
export async function exportFormula(formula: Formula, format: FormulaFormat): Promise<string> {
  if (format === "latex") return formula.latex;
  if (format === "markdown") return formula.display ? `$$\n${formula.latex}\n$$` : `$${formula.latex}$`;
  const math = sanitizeFormula(await renderFormula(formula, "mathml"), true).querySelector("math");
  if (!math) throw new Error("Formula export did not produce MathML");
  if (format === "mathml") return math.outerHTML;
  const tag = formula.display ? "div" : "span";
  return `<${tag}>${math.outerHTML}</${tag}>`;
}

const eagerFormulas = 64;
const preloadMargin = { rootMargin: "600px 0px", scrollMargin: "600px 0px" };

function observeFormulas() {
  const pending = new Map<Element, () => void>();
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      pending.get(entry.target)?.();
      pending.delete(entry.target);
    }
  }, preloadMargin);
  onCleanup(() => { observer.disconnect(); pending.clear(); });
  return (element: HTMLElement, load: () => void) => {
    pending.set(element, load);
    observer.observe(element);
  };
}

export function createMessageMath(cache: FormulaCache) {
  let count = 0;
  let defer: ReturnType<typeof observeFormulas> | undefined;
  return (formula: Formula) => {
    if (++count > eagerFormulas) defer ??= observeFormulas();
    return <MathFormula formula={formula} cache={cache} defer={defer} />;
  };
}

function MathFormula(props: { formula: Formula; cache: FormulaCache; defer?: ReturnType<typeof observeFormulas> }) {
  let content!: HTMLSpanElement;
  let disposed = false;
  let disposeLayout: (() => void) | undefined;
  const [status, setStatus] = createSignal(props.defer ? "" : "Loading formula");
  onCleanup(() => { disposed = true; disposeLayout?.(); });
  const element = <span class={`math-formula${props.formula.display ? " math-display" : ""}`} tabIndex={0}
    aria-label="Formula" aria-busy={true} ref={node => { formulas.set(node, props.formula); }}>
    <span ref={content} class="math-content"><code>{props.formula.latex}</code></span>
    <Show when={status()}><span class="math-status" role="status">{status()}</span></Show>
    <Show when={props.formula.display}><button type="button" class="copy-button formula-actions" aria-label="Formula actions"
      onClick={event => {
        event.stopPropagation(); openContextMenu(event.currentTarget);
      }}><Icon name="copy" /></button></Show>
  </span>;
  const show = (template: FormulaTemplate) => {
    if (disposed) return;
    mountFormula(content, template);
    setStatus("");
    disposeLayout = fitFormula(content);
  };
  const failed = () => {
    if (!disposed) setStatus("Formula unavailable; LaTeX can still be copied.");
  };
  const ready = () => {
    if (!disposed && element instanceof HTMLElement) element.setAttribute("aria-busy", "false");
  };
  const load = () => {
    const cached = props.cache.get(props.formula);
    if (cached) {
      try { show(cached); }
      catch { failed(); }
      finally { ready(); }
    } else void props.cache.read(props.formula).then(show).catch(failed).finally(ready);
  };
  if (props.defer && element instanceof HTMLElement) props.defer(element, load);
  else load();
  return element;
}
