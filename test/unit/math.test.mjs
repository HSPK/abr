import test from "node:test";
import assert from "node:assert/strict";
import { Marked } from "marked";
import { blockFormula, inlineFormula, mathExtension, plainMathParts, FORMULA_LIMIT } from "../../web/src/features/timeline/math-syntax.ts";
import { renderFormula } from "../../web/src/features/timeline/math-render.ts";

function parse(source) {
  const formulas = [];
  const html = new Marked(mathExtension(value => { formulas.push(value); return "<span>formula</span>"; })).parse(source);
  return { formulas, html };
}
test("math delimiters preserve TeX through Markdown, including the supplied bare-bracket formulas", async () => {
  const source = String.raw`[ p=\frac{#{i:r_i=1}}{n}, \qquad L_i=\sum_{\text{该 rollout 的所有轮次}}\text{输出 token 数} ]

\[ \boxed{\widetilde R_i=r_i-0.25,p,\frac{L_i}{129024}} \]

$$ \boxed{A_i=(r_i-\bar r)-0.25,p,\frac{L_i-\bar L}{129024}} $$

Inline $r_i$ and \(p=\frac{1}{n}\).`;
  const { formulas } = parse(source);
  assert.equal(formulas.length, 5);
  assert.deepEqual(formulas.map(value => value.display), [true, true, true, false, false]);
  assert.match(formulas[0].latex, /\\#/);
  for (const formula of formulas) assert.match(await renderFormula(formula), /<math/);
  assert.equal(parse(String.raw`Text \[x_i\] continues`).formulas[0].display, true);
});
test("code, Markdown links, escaped dollars, currency and incomplete streaming formulas remain text", () => {
  const source = [
    "`$code$`", "```tex\n\\[code\\]\n$$code$$\n```",
    "[Link](https://example.com)", "[ordinary brackets]", String.raw`\$20 and \$30`, "$5 and $10",
    String.raw`\[unfinished`, "$unfinished", String.raw`Text \\(not math\\)`,
  ].join("\n\n");
  assert.equal(parse(source).formulas.length, 0);
  assert.match(parse(source).html, /<a href="https:\/\/example.com">Link<\/a>/);
  assert.equal(parse(String.raw`\[unfinished\]`).formulas.length, 1);
});
test("bounded parsing and fresh macros prevent pathological or cross-formula expansion", async () => {
  assert.equal(blockFormula(`$$${"x".repeat(FORMULA_LIMIT + 1)}$$`), undefined);
  assert.equal(inlineFormula(`$${"x".repeat(FORMULA_LIMIT + 1)}$`), undefined);
  await assert.rejects(renderFormula({ latex: String.raw`\def\a{\a}\a`, display: false }));
  await renderFormula({ latex: String.raw`\gdef\abrmacro{x}\abrmacro`, display: false });
  await assert.rejects(renderFormula({ latex: String.raw`\abrmacro`, display: false }));
  await assert.rejects(renderFormula({ latex: String.raw`\frac{`, display: false }));
});
test("untrusted TeX cannot insert links or load remote resources", async () => {
  for (const latex of [String.raw`\href{javascript:alert(1)}{x}`, String.raw`\includegraphics{https://example.com/secret}`,
    String.raw`\htmlClass{attacker}{x}`]) {
    const markup = await renderFormula({ latex, display: true });
    assert.doesNotMatch(markup, /<(?:a|img)\b|class="attacker"/);
  }
});

test("user messages render only formulas while preserving literal Markdown, HTML and code", () => {
  const source = "**bold** [Link](https://example.com) `<b>$code$</b>`\n\n```tex\n$x$\n```\n\n<b>literal</b>";
  assert.equal(plainMathParts(source).join(""), source);
  const parts = plainMathParts("Original **bold $r_i$** and `$code$`.");
  assert.deepEqual(parts.filter(value => typeof value !== "string"), [{ latex: "r_i", display: false }]);
  assert.equal(parts.map(value => typeof value === "string" ? value : "$r_i$").join(""), "Original **bold $r_i$** and `$code$`.");
});
