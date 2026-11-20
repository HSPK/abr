import type { KatexOptions } from "katex";
import { FORMULA_LIMIT, type Formula } from "./math-syntax.ts";

let library: Promise<typeof import("katex")> | undefined;
export async function renderFormula(formula: Formula, output: KatexOptions["output"] = "htmlAndMathml") {
  if (formula.latex.length > FORMULA_LIMIT) throw new Error("Formula is too large to render");
  library ??= import("katex").catch(error => { library = undefined; throw error; });
  const katex = await library;
  const markup = katex.default.renderToString(formula.latex, {
    displayMode: formula.display, output, throwOnError: true, trust: false,
    strict: "ignore", maxExpand: 1000, maxSize: 20, macros: {},
  });
  if (markup.length > 256 * 1024) throw new Error("Rendered formula is too large");
  return markup;
}
