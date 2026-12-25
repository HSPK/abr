import { Marked, type MarkedExtension, type Token, type Tokens } from "marked";

export interface Formula { latex: string; display: boolean }
export const FORMULA_LIMIT = 8192;
export const formulaFormats = ["latex", "markdown", "html", "mathml"] as const;
export type FormulaFormat = typeof formulaFormats[number];

function literalHashes(source: string) {
  return source.replace(/\\[\s\S]|#(?![1-9#])/g, value => value === "#" ? "\\#" : value);
}

function token(raw: string, latex: string, display: boolean) {
  return { type: "abrMath", raw, formula: { latex: literalHashes(latex.trim()), display } };
}

export function blockFormula(source: string) {
  const bounded = source.slice(0, FORMULA_LIMIT + 16);
  const match = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\[([^\n]+?)\])[ \t]*(?:\n|$)/.exec(bounded);
  if (!match) return;
  const latex = match[1] ?? match[2] ?? match[3]!;
  if (!latex.trim() || latex.length > FORMULA_LIMIT || match[3] !== undefined && !/\\[a-zA-Z]+/.test(latex)) return;
  return token(match[0], latex, true);
}

export function inlineFormula(source: string) {
  const bounded = source.slice(0, FORMULA_LIMIT + 8);
  const close = bounded.startsWith("\\(") ? "\\)" : bounded.startsWith("\\[") ? "\\]" : bounded.startsWith("$$") ? "$$" : undefined;
  if (close) {
    const end = bounded.indexOf(close, 2), display = close !== "\\)";
    if (end > 2 && end - 2 <= FORMULA_LIMIT && (display || !bounded.slice(2, end).includes("\n"))) return token(bounded.slice(0, end + 2), bounded.slice(2, end), display);
    return;
  }
  if (!bounded.startsWith("$") || bounded.startsWith("$$") || /\s/.test(bounded[1] ?? " ")) return;
  for (let index = 1; index < bounded.length && bounded[index] !== "\n"; index++) {
    if (bounded[index] === "\\") { index++; continue; }
    if (bounded[index] !== "$") continue;
    if (index === 1 || index - 1 > FORMULA_LIMIT || /\s/.test(bounded[index - 1]!) || /[\d$]/.test(bounded[index + 1] ?? "")) return;
    return token(bounded.slice(0, index + 1), bounded.slice(1, index), false);
  }
}

export function mathExtension(placeholder: (formula: Formula) => string): MarkedExtension {
  const render = (value: Tokens.Generic) => placeholder(value.formula as Formula);
  return { extensions: [
    // Marked skips the first character for start hints. Only a real newline starts another block, not the ! in ![alt].
    { name: "abrMath", level: "block", start: source => source.search(/(?<=\n)(?:\$\$|\\\[|\[)/),
      tokenizer: blockFormula, renderer: render },
    { name: "abrMath", level: "inline", start: source => source.search(/\$|\\[([]/),
      tokenizer: inlineFormula, renderer: render },
  ] };
}

export function plainMathParts(source: string): (string | Formula)[] {
  if (!/[\[$]|\\\(/.test(source)) return [source];
  function walk(tokens: Token[], text: string): (string | Formula)[] {
    const parts: (string | Formula)[] = [];
    let cursor = 0;
    for (const token of tokens) {
      const start = text.indexOf(token.raw, cursor);
      if (start < 0) return [text];
      parts.push(text.slice(cursor, start));
      if (token.type === "abrMath" && "formula" in token) parts.push(token.formula as Formula);
      else if ("tokens" in token && Array.isArray(token.tokens)) parts.push(...walk(token.tokens, token.raw));
      else parts.push(token.raw);
      cursor = start + token.raw.length;
    }
    parts.push(text.slice(cursor));
    return parts;
  }
  return walk(new Marked(mathExtension(() => "")).lexer(source), source);
}
