import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { writeFile } from "node:fs/promises";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

test("tab and project interactions stay responsive with a populated workspace", async ({ page, request }, info) => {
  test.setTimeout(90000);
  const reset = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { large: 100000, manySessions: 80, projectGroups: 20 },
  });
  expect(reset.ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", /[1-9]/);
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "1000");
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.locator("#message").fill("Preserve the draft while switching tabs");
  await page.evaluate(() => {
    window.__navigationMetrics = [];
    window.__navigationProjections = 0;
    new MutationObserver(records => { window.__navigationProjections += records.length; })
      .observe(document.querySelector("#events"), { attributes: true, attributeFilter: ["data-buffered-events"] });
    const pending = new WeakMap();
    document.addEventListener("click", event => {
      const target = event.target instanceof Element && event.target.closest(".project-toggle,.workspace-tab");
      if (!target) return;
      const start = performance.now();
      const metric = { kind: target.matches(".project-toggle") ? "project" : target.id, handlerMs: 0, paintMs: 0 };
      pending.set(event, { metric, start });
      requestAnimationFrame(() => requestAnimationFrame(() => {
        metric.paintMs = performance.now() - start;
        window.__navigationMetrics.push(metric);
      }));
    }, true);
    document.addEventListener("click", event => {
      const sample = pending.get(event);
      if (sample) sample.metric.handlerMs = performance.now() - sample.start;
    });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const before = await cdp.send("Performance.getMetrics");
  for (let cycle = 0; cycle < 6; cycle++) {
    await page.locator("#machines-tab").click();
    await expect(page.locator("#machines-page")).toBeVisible();
    await page.locator("#notifications-tab").click();
    await page.locator("#sessions-tab").click();
    await expect(page.locator("#message")).toHaveValue("Preserve the draft while switching tabs");
    const project = page.locator('.project-group[data-project="/workspace/project-0"] .project-toggle');
    await project.click();
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await project.click();
    await expect(project).toHaveAttribute("aria-expanded", "true");
  }
  await expect.poll(() => page.evaluate(() => window.__navigationMetrics.length)).toBe(30);
  const projections = await page.evaluate(() => window.__navigationProjections);
  const after = await cdp.send("Performance.getMetrics");
  const events = await page.evaluate(() => window.__navigationMetrics);
  const metrics = Object.fromEntries(["LayoutDuration", "RecalcStyleDuration", "ScriptDuration"].map(name => [
    name, (after.metrics.find(item => item.name === name).value - before.metrics.find(item => item.name === name).value) * 1000,
  ]));
  const summary = Object.fromEntries([...new Set(events.map(event => event.kind))].map(kind => {
    const samples = events.filter(event => event.kind === kind);
    return [kind, { handlerMaxMs: Math.max(...samples.map(event => event.handlerMs)),
      paintMaxMs: Math.max(...samples.map(event => event.paintMs)) }];
  }));
  await info.attach("navigation-performance", { body: JSON.stringify({ metrics, summary, projections, events }, null, 2), contentType: "application/json" });
  await writeFile(info.outputPath("navigation-performance.json"), JSON.stringify({ metrics, summary, projections, events }, null, 2));
  expect(projections).toBe(0);
  expect(Math.max(...events.map(event => event.handlerMs))).toBeLessThan(150);
  expect(Math.max(...events.map(event => event.paintMs))).toBeLessThan(250);
});
