import DOMPurify from "dompurify";
import { renderFormula } from "./math-render.ts";
import type { Formula } from "./math-syntax.ts";
import { BoundedCache } from "./state.ts";

type Properties = readonly (readonly [string, string])[];
export interface FormulaTemplate {
  fragment: DocumentFragment;
  styles: Properties[];
  weight: number;
}

export function sanitizeFormula(markup: string, mathOnly = false) {
  return DOMPurify.sanitize(markup, { RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: mathOnly ? { mathMl: true } : { html: true, mathMl: true, svg: true },
    FORBID_TAGS: ["a", "img", "style", "annotation-xml"],
    FORBID_ATTR: ["href", "src", "xlink:href"],
  });
}

function prepare(markup: string, source: string): FormulaTemplate {
  const fragment = sanitizeFormula(markup.replace(/\bstyle="([^"]*)"/g, 'data-abr-math-style="$1"'));
  const styles: Properties[] = [];
  for (const element of fragment.querySelectorAll("[data-abr-math-style]")) {
    if (!(element instanceof HTMLElement || element instanceof SVGElement)) {
      element.removeAttribute("data-abr-math-style");
      continue;
    }
    const declaration = document.createElement("span").style;
    declaration.cssText = element.getAttribute("data-abr-math-style") ?? "";
    styles.push([...declaration].map(name => [name, declaration.getPropertyValue(name)] as const));
    element.setAttribute("data-abr-math-style", "");
  }
  const weight = 1024 + 2 * (source.length + markup.length) + fragment.querySelectorAll("*").length * 256 +
    styles.reduce((sum, properties) => sum + 64 + properties.reduce((size, [name, value]) => size + 64 + 2 * (name.length + value.length), 0), 0);
  return { fragment, styles, weight };
}

export function mountFormula(content: HTMLElement, template: FormulaTemplate) {
  const fragment = document.importNode(template.fragment, true);
  const elements = [...fragment.querySelectorAll<HTMLElement | SVGElement>("[data-abr-math-style]")];
  for (const element of elements) element.removeAttribute("data-abr-math-style");
  content.replaceChildren(fragment);
  // Clone only inert markup, then restore generated geometry via CSSOM under the existing CSP.
  elements.forEach((element, index) => {
    for (const [name, value] of template.styles[index]) element.style.setProperty(name, value);
  });
}

export class FormulaCache {
  readonly entries = new BoundedCache<string, FormulaTemplate>(512, { maxWeight: 16 * 1024 * 1024, weigh: template => template.weight });
  private readonly pending = new Map<string, Promise<FormulaTemplate>>();
  private version = 0;
  private readonly render: (formula: Formula) => Promise<string>;
  constructor(render: (formula: Formula) => Promise<string> = renderFormula) { this.render = render; }
  private key(formula: Formula) { return `${formula.display ? "display" : "inline"}:${formula.latex}`; }
  get(formula: Formula) { return this.entries.get(this.key(formula)); }
  clear() { this.version++; this.entries.clear(); this.pending.clear(); }
  async read(formula: Formula): Promise<FormulaTemplate> {
    const cached = this.get(formula);
    if (cached) return cached;
    const key = this.key(formula), pending = this.pending.get(key);
    if (pending) return pending;
    const version = this.version, source = { latex: formula.latex, display: formula.display };
    const promise = this.render(source).then(markup => {
      const template = prepare(markup, source.latex);
      if (version === this.version && template.weight <= this.entries.maxWeight) this.entries.set(key, template);
      return template;
    });
    if (this.pending.size < this.entries.limit) this.pending.set(key, promise);
    try { return await promise; }
    finally { if (this.pending.get(key) === promise) this.pending.delete(key); }
  }
}
