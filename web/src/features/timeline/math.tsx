import { createSignal, onCleanup, Show } from "solid-js";
import DOMPurify from "dompurify";
import { Icon } from "../../components/index.tsx";
import { openContextMenu } from "../../shared/menu-trigger.ts";
import { renderFormula } from "./math-render.ts";
import type { Formula, FormulaFormat } from "./math-syntax.ts";
import "katex/dist/katex.min.css";
import "@fontsource/noto-sans-sc/chinese-simplified-400.css";
import "./math.css";

const formulas = new WeakMap<Element, Formula>();
export function formulaFor(target: Element | null) {
  const element = target?.closest(".math-formula");
  return element ? formulas.get(element) : undefined;
}
function sanitized(markup: string, mathOnly = false) {
  return DOMPurify.sanitize(markup, { RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: mathOnly ? { mathMl: true } : { html: true, mathMl: true, svg: true },
    FORBID_TAGS: ["a", "img", "style", "annotation-xml"],
    FORBID_ATTR: ["href", "src", "xlink:href"],
  });
}
export async function exportFormula(formula: Formula, format: FormulaFormat): Promise<string> {
  if (format === "latex") return formula.latex;
  if (format === "markdown") return formula.display ? `$$\n${formula.latex}\n$$` : `$${formula.latex}$`;
  const math = sanitized(await renderFormula(formula, "mathml"), true).querySelector("math");
  if (!math) throw new Error("Formula export did not produce MathML");
  if (format === "mathml") return math.outerHTML;
  const tag = formula.display ? "div" : "span";
  return `<${tag}>${math.outerHTML}</${tag}>`;
}

export function MathFormula(props: { formula: Formula }) {
  let content!: HTMLSpanElement;
  let disposed = false;
  const [status, setStatus] = createSignal("Loading formula");
  onCleanup(() => { disposed = true; });
  const element = <span class={`math-formula${props.formula.display ? " math-display" : ""}`} tabIndex={0}
    aria-label="Formula" aria-busy={true} ref={node => { formulas.set(node, props.formula); }}>
    <span ref={content} class="math-content"><code>{props.formula.latex}</code></span>
    <Show when={status()}><span class="math-status" role="status">{status()}</span></Show>
    <Show when={props.formula.display}><button type="button" class="copy-button formula-actions" aria-label="Formula actions"
      title="Copy formula as LaTeX, Markdown, HTML or MathML" onClick={event => {
        event.stopPropagation(); openContextMenu(event.currentTarget);
      }}><Icon name="copy" /></button></Show>
  </span>;
  void renderFormula(props.formula).then(markup => {
    if (disposed) return;
    const fragment = sanitized(markup.replace(/\bstyle="([^"]*)"/g, 'data-abr-math-style="$1"'));
    const styles = [...fragment.querySelectorAll("[data-abr-math-style]")].flatMap(element => {
      if (!(element instanceof HTMLElement || element instanceof SVGElement)) return [];
      const declaration = document.createElement("span").style;
      declaration.cssText = element.getAttribute("data-abr-math-style") ?? "";
      const properties = [...declaration].map(name => [name, declaration.getPropertyValue(name)] as const);
      element.removeAttribute("data-abr-math-style");
      return [{ element, properties }];
    });
    content.replaceChildren(fragment);
    // Apply generated geometry via CSSOM; do not weaken the page's inline-style CSP.
    for (const { element, properties } of styles) for (const [name, value] of properties) element.style.setProperty(name, value);
    setStatus("");
  }).catch(() => {
    if (!disposed) setStatus("Formula unavailable; LaTeX can still be copied.");
  }).finally(() => {
    if (!disposed && element instanceof HTMLElement) element.setAttribute("aria-busy", "false");
  });
  return element;
}
