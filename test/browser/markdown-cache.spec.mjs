import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";

async function harness(page) {
  await page.route("**/markdown-harness", route => route.fulfill({
    contentType: "text/html", body: '<!doctype html><html><head><link rel="stylesheet" href="/assets/index.css"></head><body></body></html>',
  }));
  await page.goto("/markdown-harness");
  await page.evaluate(async () => {
    const { createRenderer } = await import("/test-harness.js");
    window.markdownFixture = {
      render: createRenderer({
        localLink: (id, href) => () => { window.openedFile = { id, href }; },
      }),
      entry(content, sessionId = "one", citations) {
        return { key: `event:${sessionId}`, revision: "r", sequence: 1, event: {
          id: sessionId, sessionId, generation: "g1", timestamp: "2026-01-01T00:00:00Z",
          type: "assistant.message", data: { content, citations },
        } };
      },
    };
  });
}

test("reopening unchanged Markdown reuses sanitized templates rather than parsing every message again", async ({ page }, info) => {
  await harness(page);
  const result = await page.evaluate(() => {
    const { render, entry } = window.markdownFixture;
    const parse = DOMParser.prototype.parseFromString;
    let parses = 0;
    DOMParser.prototype.parseFromString = function (...args) { parses++; return parse.apply(this, args); };
    const contents = Array.from({ length: 24 }, (_, i) =>
      `# Reply ${i}\n\n${"A paragraph with **formatting**, \`code\` and [a source](https://example.com).\n\n".repeat(12)}` +
      "| Key | Value |\n| --- | --- |\n| ready | yes |\n\n```js\nconst ready = true;\n```");
    const sample = () => {
      const before = parses, start = performance.now();
      for (const content of contents) render.disposeEvent(render.event(entry(content)));
      return { parses: parses - before, elapsedMs: performance.now() - start };
    };
    try {
      const result = { cold: sample(), warm: sample(), repeated: sample() };
      render.clearMarkdown();
      return { ...result, cleared: sample() };
    }
    finally { DOMParser.prototype.parseFromString = parse; render.dispose(); }
  });
  await writeFile(info.outputPath("markdown-performance.json"), JSON.stringify(result, null, 2));
  await info.attach("markdown-performance", { body: JSON.stringify(result), contentType: "application/json" });
  expect(result.cold.parses).toBeGreaterThan(0);
  expect(result.warm.parses).toBe(0);
  expect(result.repeated.parses).toBe(0);
  expect(result.cleared.parses).toBe(result.cold.parses);
});

test("cached Markdown clones keep citations and local file links bound to each message", async ({ page }) => {
  await harness(page);
  await page.evaluate(() => {
    const { render, entry } = window.markdownFixture;
    const content = "[Report](file:///workspace/report.html)\n\nSource \uE200cite\uE202source\uE201.\n\n<script>window.unsafe = true</script><img src=https://example.invalid/leak>";
    for (const id of ["one", "two"]) {
      const element = render.event(entry(content, id, { sources: [
        { id: "source", provider: "fixture", title: `Source ${id}`, url: `https://example.com/${id}` },
      ], spans: [] }));
      element.dataset.probe = id;
      document.body.append(element);
    }
  });
  for (const id of ["one", "two"]) {
    const message = page.locator(`[data-probe="${id}"]`);
    const link = message.getByRole("link", { name: "Report", exact: true });
    await expect(link).not.toHaveAttribute("target", "_blank");
    await link.click();
    expect(await page.evaluate(() => window.openedFile)).toEqual({ id, href: "file:///workspace/report.html" });
    await expect(message.locator(".message-citation")).toHaveAttribute("href", `https://example.com/${id}`);
    await expect(message.locator("script,img")).toHaveCount(0);
  }
  expect(await page.evaluate(() => window.unsafe)).toBeUndefined();
});

test("artifact links require explicit local targets and never load Markdown images", async ({ page }) => {
  await harness(page);
  await page.evaluate(() => {
    const { render, entry } = window.markdownFixture;
    const content = "下载全部图表 ZIP · [Bad](sandbox://other/a.zip) · [Relative](sandbox:a.zip)\n\n" +
      "![Remote](https://example.invalid/a.png) · [![Cover](sandbox:/mnt/data/cover.png)](sandbox:/mnt/data/chart.html)\n\n" +
      "| Chart |\n| --- |\n| [查看](sandbox:/mnt/data/r13-swe.png) |";
    document.body.append(render.event(entry(content)));
  });
  await expect(page.locator(".markdown img")).toHaveCount(0);
  await expect(page.locator(".markdown a")).toHaveText(["Cover", "查看"]);
  await expect(page.getByRole("link", { name: "Cover" })).toHaveAttribute("title", "/mnt/data/chart.html");
  await page.getByRole("link", { name: "查看" }).click();
  expect(await page.evaluate(() => window.openedFile)).toEqual({ id: "one", href: "sandbox:/mnt/data/r13-swe.png" });
});

test("hydrating a compact reply retains the reading range but replaces changed Markdown and controls", async ({ page }) => {
  await harness(page);
  const result = await page.evaluate(() => {
    const { entry, render } = window.markdownFixture;
    const prefix = "A stable **reading line**.\n\n[File](file:///workspace/report.html)\n\n";
    const preview = entry(prefix + "Last *partial");
    preview.event.data.contentTruncated = true;
    const row = render.event(preview);
    document.body.append(row);
    const node = row.querySelector("strong").firstChild, link = row.querySelector(".markdown a");
    const range = document.createRange();
    range.selectNodeContents(node);
    const before = range.getBoundingClientRect().top;
    render.event({ ...entry(prefix + "Last *partial paragraph*, now complete."), messageDetailLoaded: true }, row);
    const hydratedLink = row.querySelector(".markdown a");
    render.event(entry(prefix + "Last *partial paragraph*, now complete.\n\nA live update."), row);
    const currentLink = row.querySelector(".markdown a");
    currentLink.click();
    return { connected: node.isConnected, text: range.toString(), shift: range.getBoundingClientRect().top - before,
      newLink: link !== hydratedLink && hydratedLink !== currentLink, linkWorks: window.openedFile?.id === "one",
      completed: row.querySelector("em")?.textContent };
  });
  expect(result).toEqual({ connected: true, text: "reading line", shift: 0, newLink: true, linkWorks: true, completed: "partial paragraph" });
});

test("cached Markdown controls and formulas survive disposal of the original row", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await harness(page);
  await page.evaluate(() => {
    const { render, entry } = window.markdownFixture;
    const content = "| Value | State |\n| --- | --- |\n| **Kept** | yes |\n\n```js\nconst kept = true;\n```\n\nFormula $x^2$.";
    const original = render.event(entry(content, "one"));
    document.body.append(original);
    const next = render.event(entry(content, "two"));
    document.body.append(next);
    render.disposeEvent(original);
    original.remove();
  });
  await expect(page.locator(".math-formula")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator(".katex")).toBeVisible();
  await page.locator(".markdown-table").hover();
  await page.getByRole("button", { name: "Copy table", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("| Value | State |\n| --- | --- |\n| **Kept** | yes |");
  await page.getByRole("button", { name: "Copy code", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("const kept = true;");
  expect(await page.evaluate(() => window.markdownFixture.render.formulaFor(document.querySelector(".math-formula"))))
    .toEqual({ latex: "x^2", display: false });
  await expect(page.locator("[data-abr-math],[data-abr-table]")).toHaveCount(0);
});

test("oversized Markdown does not evict reusable templates and each read returns an independent clone", async ({ page }) => {
  await harness(page);
  const result = await page.evaluate(async () => {
    const { MarkdownCache } = await import("/test-harness.js");
    const cache = new MarkdownCache();
    cache.entries.maxWeight = 8192;
    const text = "**Reusable** template", first = cache.read(text);
    first.fragment.replaceChildren(document.createTextNode("Changed clone"));
    cache.read("Oversized ".repeat(8192));
    const retained = cache.entries.values.has(text);
    const next = cache.read(text);
    cache.clear();
    return { retained, content: next.fragment.textContent, cleared: cache.entries.values.size };
  });
  expect(result).toEqual({ retained: true, content: "Reusable template\n", cleared: 0 });
});

test("rehydrating cached formulas batches geometry work instead of flushing styles for every formula", async ({ page }, info) => {
  await harness(page);
  const content = Array.from({ length: 32 }, (_, i) => `Formula ${i}: $x_${i}^2 + y_${i}^2 = z_${i}^2$.`).join("\n\n");
  await page.evaluate(content => {
    const { render, entry } = window.markdownFixture;
    window.formulaRow = render.event(entry(content));
    document.body.append(window.formulaRow);
  }, content);
  await expect(page.locator('.math-formula[aria-busy="false"]')).toHaveCount(32);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
    window.markdownFixture.render.disposeEvent(window.formulaRow); window.formulaRow.remove();
    await new Promise(requestAnimationFrame);
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const before = await cdp.send("Performance.getMetrics");
  await page.evaluate(content => {
    const { render, entry } = window.markdownFixture;
    document.body.append(render.event(entry(content, "again")));
  }, content);
  await expect(page.locator('.math-formula[aria-busy="false"]')).toHaveCount(32);
  await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
  const after = await cdp.send("Performance.getMetrics");
  await cdp.detach();
  const delta = name => after.metrics.find(item => item.name === name).value - before.metrics.find(item => item.name === name).value;
  const result = { formulas: 32, layouts: delta("LayoutCount"), styleRecalculations: delta("RecalcStyleCount"),
    layoutMs: delta("LayoutDuration") * 1000, styleMs: delta("RecalcStyleDuration") * 1000 };
  await writeFile(info.outputPath("formula-layout-performance.json"), JSON.stringify(result, null, 2));
  await info.attach("formula-layout-performance", { body: JSON.stringify(result), contentType: "application/json" });
  expect(result.styleRecalculations).toBeLessThan(12);
  expect(result.layouts).toBeLessThan(8);
});

test("reopening formulas reuses safe geometry without parsing again or showing loading placeholders", async ({ page }, info) => {
  await harness(page);
  const result = await page.evaluate(async () => {
    const { render, entry } = window.markdownFixture;
    const content = Array.from({ length: 24 }, (_, i) =>
      `Formula ${i}: $\\frac{x_${i}^2}{y_${i}+1}$.`).join("\n\n");
    const parse = DOMParser.prototype.parseFromString;
    let parses = 0;
    DOMParser.prototype.parseFromString = function (...args) { parses++; return parse.apply(this, args); };
    const sample = async id => {
      const before = parses, start = performance.now(), row = render.event(entry(content, id));
      document.body.append(row);
      const loading = row.querySelectorAll('.math-formula[aria-busy="true"]').length;
      while (row.querySelector('.math-formula[aria-busy="true"]')) {
        if (performance.now() - start > 5000) throw new Error("Formulas did not finish rendering");
        await new Promise(requestAnimationFrame);
      }
      const result = { parses: parses - before, elapsedMs: performance.now() - start,
        loading, formulas: row.querySelectorAll(".katex").length };
      render.disposeEvent(row); row.remove();
      return result;
    };
    try {
      const cold = await sample("cold"), warm = await sample("warm"), repeated = await sample("repeated");
      render.clearMarkdown();
      return { cold, warm, repeated, cleared: await sample("cleared") };
    } finally { DOMParser.prototype.parseFromString = parse; render.dispose(); }
  });
  await writeFile(info.outputPath("formula-cache-performance.json"), JSON.stringify(result, null, 2));
  await info.attach("formula-cache-performance", { body: JSON.stringify(result), contentType: "application/json" });
  expect(result.cold.formulas).toBe(24);
  expect(result.warm.formulas).toBe(24);
  expect(result.repeated.formulas).toBe(24);
  expect(result.cold.parses).toBeGreaterThan(0);
  expect(result.warm.parses).toBe(0);
  expect(result.repeated.parses).toBe(0);
  expect(result.warm.loading).toBe(0);
  expect(result.repeated.loading).toBe(0);
  expect(result.cleared.parses).toBe(result.cold.parses);
});

test("formula templates separate display modes and keep each clone's geometry and markup independent", async ({ page }) => {
  await harness(page);
  const result = await page.evaluate(async () => {
    const { FormulaCache, mountFormula } = await import("/test-harness.js");
    const cache = new FormulaCache(), formula = { latex: "\\frac{x}{y}", display: false };
    const inline = await cache.read(formula), display = await cache.read({ ...formula, display: true });
    const original = document.createElement("span"), clone = document.createElement("span"), block = document.createElement("span");
    mountFormula(original, inline);
    const height = original.querySelector(".katex-strut").style.height;
    original.querySelector(".katex-strut").style.height = "0px";
    original.querySelector(".katex").textContent = "Changed clone";
    mountFormula(clone, inline); mountFormula(block, display);
    return { originalHeight: height, cloneHeight: clone.querySelector(".katex-strut").style.height,
      untouched: !clone.textContent.includes("Changed clone"), inlineBlocks: clone.querySelectorAll(".katex-display").length,
      displayBlocks: block.querySelectorAll(".katex-display").length,
      inlineStylesInTemplate: inline.fragment.querySelectorAll("[style]").length,
      internalAttributes: clone.querySelectorAll("[data-abr-math-style]").length };
  });
  expect(result.originalHeight).not.toBe("");
  expect(result.cloneHeight).toBe(result.originalHeight);
  expect(result).toMatchObject({ untouched: true, inlineBlocks: 0, displayBlocks: 1, inlineStylesInTemplate: 0, internalAttributes: 0 });
});

test("formula caching coalesces pending work, isolates clears and retries failed compilation", async ({ page }) => {
  await harness(page);
  const result = await page.evaluate(async () => {
    const { FormulaCache } = await import("/test-harness.js");
    const work = [], cache = new FormulaCache(formula => new Promise((resolve, reject) => work.push({ formula, resolve, reject })));
    const formula = { latex: "x", display: false };
    const old = cache.read(formula), sameOld = cache.read(formula), initialCalls = work.length;
    cache.clear();
    const current = cache.read(formula);
    work[0].resolve("<span>Old</span>");
    await Promise.all([old, sameOld]);
    const staleEntries = cache.entries.values.size, joined = cache.read(formula), callsAfterOld = work.length;
    work[1].resolve("<span>Current</span>");
    const values = await Promise.all([current, joined]);
    cache.clear();
    const failing = cache.read(formula).catch(error => error.message);
    work[2].reject(new Error("Compilation failed"));
    const error = await failing, failureCached = Boolean(cache.get(formula));
    const retry = cache.read(formula);
    work[3].resolve("<span>Recovered</span>");
    await retry;
    return { initialCalls, staleEntries, callsAfterOld, shared: values[0] === values[1],
      current: values[0].fragment.textContent, error, failureCached, recovered: cache.get(formula).fragment.textContent };
  });
  expect(result).toEqual({ initialCalls: 1, staleEntries: 0, callsAfterOld: 2, shared: true,
    current: "Current", error: "Compilation failed", failureCached: false, recovered: "Recovered" });
});

test("formula cache bounds entries and estimated bytes without oversized formulas evicting useful templates", async ({ page }) => {
  await harness(page);
  const result = await page.evaluate(async () => {
    const { FormulaCache } = await import("/test-harness.js");
    const cache = new FormulaCache(async formula => `<span>${formula.latex === "large" ? "x".repeat(9000) : formula.latex}</span>`);
    cache.entries.limit = 2;
    cache.entries.maxWeight = 8192;
    const formula = latex => ({ latex, display: false });
    await cache.read(formula("first")); await cache.read(formula("second"));
    cache.get(formula("first"));
    await cache.read(formula("third"));
    const evicted = !cache.get(formula("second"));
    await cache.read(formula("large"));
    const retained = Boolean(cache.get(formula("first")) && cache.get(formula("third")));
    const result = { evicted, retained, oversizedCached: Boolean(cache.get(formula("large"))),
      entries: cache.entries.values.size, bounded: cache.entries.weight <= cache.entries.maxWeight };
    cache.clear();
    return { ...result, cleared: cache.entries.values.size, clearedWeight: cache.entries.weight };
  });
  expect(result).toEqual({ evicted: true, retained: true, oversizedCached: false, entries: 2, bounded: true, cleared: 0, clearedWeight: 0 });
});
