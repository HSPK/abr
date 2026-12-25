import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

const formulas = [
  String.raw`p=\frac{#{i:r_i=1}}{n}, \qquad L_i=\sum_{\text{该 rollout 的所有轮次}}\text{输出 token 数}`,
  String.raw`\boxed{\widetilde R_i=r_i-0.25,p,\frac{L_i}{129024}}`,
  String.raw`\boxed{ A_i=\widetilde R_i-\overline{\widetilde R} =(r_i-\bar r)-0.25,p,\frac{L_i-\bar L}{129024} }`,
];
const sample = formulas.map(source => `[ ${source} ]`).join("\n\n");
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request, source = sample) {
  await control(request, "reset");
  await control(request, "events", { prefix: `${source}\n\n` });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
async function copy(page, formula, format) {
  await formula.hover();
  await formula.getByRole("button", { name: "Formula actions", exact: true }).click();
  await page.getByRole("menuitem", { name: `Copy formula as ${format}`, exact: true }).click();
  await expect(page.locator("#toast")).toBeHidden();
  return page.evaluate(() => navigator.clipboard.readText());
}

async function expectUnscrollableMath(page) {
  await expect.poll(() => page.locator(".math-formula, .math-content").evaluateAll(elements => elements.every(element => {
    const style = getComputedStyle(element);
    element.scrollLeft = 10;
    element.scrollTop = 10;
    return style.overflowX === "visible" && style.overflowY === "visible" && element.scrollLeft === 0 && element.scrollTop === 0;
  }))).toBe(true);
  await expect.poll(() => page.locator(".math-content .katex-html > .katex-base").evaluateAll(elements => elements.length > 0 && elements.every(element => {
    const bounds = element.closest(".markdown, .event-content").getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
  }))).toBe(true);
}

const derivation = [
  Array.from({ length: 63 }, (_, i) => `$r_{${i}}$`).join(", "),
  String.raw`\[\boxed{A_i^{(3)}=(r_i-p)-\lambda(C_i-\bar C)}\]`,
  "### 4.1 从 Constrained Optimization 推导",
  String.raw`假设我们的真实目标是：
\[\max_\theta\mathbb E[r]\]
满足：
\[\mathbb E[C]\le B\]
构造 Lagrangian：
\[\mathcal L(\theta,\lambda)=\mathbb E[r]-\lambda(\mathbb E[C]-B)\]
其中：
\[\lambda\ge0\]
固定 \(\lambda\) 后：
\[\boxed{ \max_\theta\mathbb E[r-\lambda C] }\]
这里的 \(\lambda\) 可以解释为影子价格。`,
].join("\n\n");

for (const touch of [false, true]) test.describe(`long replies on ${touch ? "mobile" : "desktop"}`, () => {
  if (touch) test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("inline and display math still render after the first 64 formulas", async ({ page, request, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await login(page, request, derivation);
    const math = page.locator(".markdown .math-formula");
    await expect(math).toHaveCount(71);
    await math.last().scrollIntoViewIfNeeded();
    await expect(math.locator(".katex")).toHaveCount(71);
    await expect(math.locator(".katex-display")).toHaveCount(6);
    await expect(math.nth(68).locator(".katex-html")).toHaveText("λ");
    await expectUnscrollableMath(page);
    await page.screenshot({ path: info.outputPath("derivation.png"), fullPage: true });
    const boxed = math.nth(69);
    if (touch) await boxed.locator(".katex-html").tap();
    else await boxed.hover();
    await boxed.getByRole("button", { name: "Formula actions" }).click();
    await page.getByRole("menuitem", { name: "Copy formula as LaTeX" }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(String.raw`\boxed{ \max_\theta\mathbb E[r-\lambda C] }`);
  });
});

test("scrolling back loads deferred user formulas without converting literal code", async ({ page, request }) => {
  await login(page, request, "Assistant text without formulas");
  await control(request, "events", { type: "user.message", prefix:
    "$r$ ".repeat(64) + " `$code$` $x^2$\n\n" + "Text\n".repeat(120) + "\n\\[y^2\\]\n\n" });
  const user = page.locator(".event.user").last();
  const math = user.locator(".math-formula");
  await expect(math).toHaveCount(66);
  await expect(math.last().locator(".katex-display")).toBeVisible();
  await math.nth(64).scrollIntoViewIfNeeded();
  await expect(math.nth(64).locator(".katex")).toBeVisible();
  await expect(user).toContainText("`$code$`");
});

for (const type of ["assistant.message", "user.message"]) test(`${type} formulas flow without scroll containers and resize without clipping`, async ({ page, request }) => {
  const source = `Short inline \\(r_i^2\\) stays in the text.\n\n${sample}\n\n` +
    `Long inline \\(${Array.from({ length: 30 }, (_, index) => `x_{${index}}`).join("+")}\\).\n\n` +
    `Boxed inline \\(\\boxed{${Array.from({ length: 20 }, (_, index) => `x_{${index}}`).join("+")}}\\).\n\n`;
  await login(page, request, type === "assistant.message" ? source : "Assistant text without formulas");
  if (type === "user.message") await control(request, "events", { type, prefix: source });
  await expect(page.locator(".math-content .katex")).toHaveCount(6);
  await expect(page.locator(".math-status")).toHaveCount(0);
  await expectUnscrollableMath(page);
  const boxed = page.locator(".math-formula").last().locator(".katex");
  const originalFontSize = await boxed.evaluate(element => getComputedStyle(element).fontSize);
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expectUnscrollableMath(page);
    if (width === 390) {
      expect(parseFloat(await boxed.evaluate(element => getComputedStyle(element).fontSize))).toBeLessThan(parseFloat(originalFontSize));
      const lines = await page.locator(".math-formula").nth(4).locator(".katex-html > .katex-base")
        .evaluateAll(elements => new Set(elements.map(element => Math.round(element.getBoundingClientRect().top))).size);
      expect(lines).toBeGreaterThan(1);
    }
  }
  await expect(boxed).toHaveCSS("font-size", originalFontSize);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390]) test(`renders the experiment formulas with local fonts and bounded layout at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const failures = [];
  await page.addInitScript(() => {
    window.mathStyleViolations = [];
    document.addEventListener("securitypolicyviolation", event => {
      if (event.effectiveDirective === "style-src-attr") window.mathStyleViolations.push(event.blockedURI);
    });
  });
  page.on("response", response => { if (response.status() >= 400 && /katex|KaTeX|noto-sans-sc-chinese/.test(response.url())) failures.push(response.url()); });
  await login(page, request);
  await expect(page.locator(".math-formula")).toHaveCount(3);
  await expect(page.locator(".math-content .katex")).toHaveCount(3);
  await expect(page.locator(".math-content math")).toHaveCount(3);
  await expect(page.locator(".math-status")).toHaveCount(0);
  expect(await page.locator(".math-content .katex-strut").first().evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThan(10);
  expect(await page.locator(".math-content .frac-line").first().evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(5);
  await page.evaluate(async () => { await document.fonts.load('16px "Erga Han"', "该轮次输出数"); await document.fonts.ready; });
  expect(await page.evaluate(() => document.fonts.check('16px "Erga Han"', "该轮次输出数"))).toBe(true);
  expect(failures).toEqual([]);
  expect(await page.evaluate(() => window.mathStyleViolations)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expectUnscrollableMath(page);
  for (const id of [DOCS, PAYMENTS]) {
    const card = page.locator(`.session-card[data-session-id="${id}"]`);
    await openSidebar(page);
    await card.click();
  }
  await expect(page.locator(".math-content .katex")).toHaveCount(3);
  await expect(page.locator(".math-status")).toHaveCount(0);
  await expectUnscrollableMath(page);
  expect(await page.evaluate(() => window.mathStyleViolations)).toEqual([]);
  expect(await page.locator(".math-content .frac-line").first().evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(5);
  const formula = page.locator(".math-formula").last();
  await formula.scrollIntoViewIfNeeded();
  await formula.focus();
  await formula.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "Copy formula as LaTeX", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: "Actions", exact: true })).toBeHidden();
  await page.screenshot({ path: info.outputPath("experiment-formulas.png"), fullPage: true });
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("copies exact LaTeX, Markdown, portable HTML and MathML without changing the message", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page, request);
  const formula = page.locator(".math-formula").nth(1);
  await expect(formula.locator(".katex")).toBeVisible();
  expect(await copy(page, formula, "LaTeX")).toBe(formulas[1]);
  expect(await copy(page, formula, "Markdown")).toBe(`$$\n${formulas[1]}\n$$`);
  const html = await copy(page, formula, "HTML");
  expect(html).toMatch(/^<div><math /);
  expect(html).toContain('xmlns="http://www.w3.org/1998/Math/MathML"');
  expect(html).not.toMatch(/<script|<style|https?:\/\/(?!www.w3.org)/);
  const mathml = await copy(page, formula, "MathML");
  expect(mathml).toMatch(/^<math /);
  expect(await page.evaluate(source => new DOMParser().parseFromString(source, "application/xml").querySelector("parsererror")?.textContent ?? "", mathml)).toBe("");
  await formula.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy message", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(sample);
});

test("invalid math remains copyable, raw HTML stays sanitized and code is not rendered as math", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page, request, [
    "$$\\frac{$$", "`$not_math$`", "```tex\n\\[not_math\\]\n```",
    "[Link](https://example.com)", "[ordinary brackets]", "$5 and $10",
    '<img src="https://invalid.example/image"><span style="color:red" onclick="alert(1)" data-abr-math="forged">Raw HTML</span>',
    String.raw`$$\href{javascript:alert(1)}{link}+\includegraphics{https://invalid.example/image}$$`,
  ].join("\n\n"));
  const invalid = page.locator(".math-formula").first();
  await expect(invalid).toContainText("Formula unavailable");
  await expect(page.locator(".math-formula")).toHaveCount(2);
  expect(await copy(page, invalid, "LaTeX")).toBe("\\frac{");
  await expect(page.locator(".markdown [onclick],.markdown img,.markdown a[href^='javascript:'],.markdown [data-abr-math]")).toHaveCount(0);
  await expect(page.locator(".markdown code").filter({ hasText: "$not_math$" })).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Link", exact: true })).toBeVisible();
});

test.describe("touch formulas", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("formula copy is accessible by tap and uses the existing clipboard fallback", async ({ page, request, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await login(page, request, `${sample}\n\nInline \\(r_i\\).`);
    await expect(page.locator(".math-content .katex")).toHaveCount(4);
    await page.evaluate(() => {
      window.nativeClipboard = navigator.clipboard;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    });

    const formula = page.locator(".math-formula").nth(1);
    const button = formula.getByRole("button", { name: "Formula actions", exact: true });
    await expect(button).toHaveCSS("opacity", "0");
    await expect(button).toHaveCSS("pointer-events", "none");
    await formula.locator(".katex-html").tap();
    await expect(button).toHaveCSS("opacity", "1");
    await expect(button).toHaveCSS("pointer-events", "auto");
    await button.tap();
    await page.getByRole("menuitem", { name: "Copy formula as LaTeX", exact: true }).tap();
    expect(await page.evaluate(() => window.nativeClipboard.readText())).toBe(formulas[1]);
    await expect(page.locator(".clipboard-copy-buffer")).toHaveCount(0);
    await page.locator(".math-formula").last().locator(".katex-html").tap();
    await expect(button).toHaveCSS("opacity", "0");
    await expect(page.getByRole("menu")).toBeHidden();
    await page.locator(".math-formula").last().locator(".katex-html").dispatchEvent("contextmenu", { bubbles: true });
    await page.getByRole("menuitem", { name: "Copy formula as LaTeX", exact: true }).tap();
    expect(await page.evaluate(() => window.nativeClipboard.readText())).toBe("r_i");
  });
});

test("user-message math renders without converting the surrounding literal text", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page, request, "Assistant text without formulas");
  await control(request, "events", { type: "user.message", prefix: String.raw`Literal **bold** and <b>HTML</b>. Inline \(r_i\).

\[A_i=r_i-\bar r\]

` });
  const user = page.locator(".event.user").last();
  await expect(user.locator(".katex")).toHaveCount(2);
  await expect(user).toContainText("Literal **bold** and <b>HTML</b>");
  await expect(user.locator(".event-content b,.event-content strong")).toHaveCount(0);
  await user.locator(".math-formula").first().locator(".katex-html").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy formula as LaTeX", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("r_i");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
