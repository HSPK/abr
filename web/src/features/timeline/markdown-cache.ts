import { Renderer } from "marked";
import { markdownFragment } from "../../shared/markdown-fragment.ts";
import { commandId } from "../../shared/command-id.ts";
import { BoundedCache } from "./state.ts";
import { mathExtension, FORMULAS_PER_MESSAGE, type Formula } from "./math-syntax.ts";

interface Template {
  fragment: DocumentFragment;
  tables: Map<string, string>;
  formulas: Map<string, Formula>;
  weight: number;
}

const staticTags = "p,br,strong,em,del,code,h1,h2,h3,h4,h5,h6,ul,ol,li,blockquote,hr";

export function retainPreviewBlocks(preview: ChildNode[], full: ChildNode[]) {
  for (let i = 0; i < preview.length && i < full.length; i++) {
    const node = preview[i];
    if (!node.isEqualNode(full[i])) break;
    // Interactive markup has per-render owners and handlers; only inert blocks can outlive that render.
    if (node instanceof Text || node instanceof Element && node.matches(staticTags) && !node.querySelector(`:not(${staticTags})`)) full[i] = node;
  }
}

export class MarkdownCache {
  readonly entries = new BoundedCache<string, Template>(512, { maxWeight: 16 * 1024 * 1024, weigh: template => template.weight });
  clear() { this.entries.clear(); }
  prepare(text: string) {
    let template = this.entries.get(text);
    if (!template) {
      const tables = new Map<string, string>(), formulas = new Map<string, Formula>();
      // Only messages with possible math delimiters need a message-bound extension.
      const extension = /[\[$]|\\\(/.test(text) ? mathExtension(formula => {
        if (formulas.size >= FORMULAS_PER_MESSAGE) return `<code>${formula.latex.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</code>`;
        const id = commandId();
        formulas.set(id, formula);
        return `<span data-abr-math="${id}"></span>`;
      }) : undefined;
      const renderer = new Renderer();
      renderer.table = function (token) {
        const id = commandId();
        tables.set(id, token.raw.trim());
        return Renderer.prototype.table.call(this, token).replace("<table>", `<table data-abr-table="${id}">`);
      };
      const { fragment, htmlLength } = markdownFragment(text, { extension, renderer });
      const weight = 1024 + 2 * (text.length + htmlLength) + fragment.querySelectorAll("*").length * 256 +
        [...tables.values()].reduce((sum, source) => sum + 128 + source.length * 2, 0) +
        [...formulas.values()].reduce((sum, formula) => sum + 128 + formula.latex.length * 2, 0);
      template = { fragment, tables, formulas, weight };
      if (weight <= this.entries.maxWeight) this.entries.set(text, template);
    }
    return template;
  }
  read(text: string) {
    const template = this.prepare(text);
    // Keep only inert markup; citations, file links, controls and Solid owners belong to each clone.
    return { fragment: document.importNode(template.fragment, true), tables: template.tables, formulas: template.formulas };
  }
}
