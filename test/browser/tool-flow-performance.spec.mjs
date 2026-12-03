import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { writeFile } from "node:fs/promises";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

test("100k dense tool events stay virtualized and never load details on hover", async ({ page, request }, info) => {
  test.setTimeout(180000);
  const seedStart = Date.now();
  const seeded = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { denseTools: 50000 }, timeout: 120000,
  });
  expect(seeded.ok()).toBe(true);
  const seedMs = Date.now() - seedStart;
  const errors = [], detailRequests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailRequests.push(request.url()); });
  const started = Date.now();
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const viewport = page.locator("#events");
  await viewport.locator(".tool-toggle").click();
  await expect.poll(async () => Number(await viewport.getAttribute("data-total-rows"))).toBeGreaterThan(20);
  const openMs = Date.now() - started;
  expect(openMs).toBeLessThan(3000);
  for (let index = 0; index < 4; index++) {
    const before = Number(await viewport.getAttribute("data-oldest-sequence"));
    await viewport.hover();
    await page.mouse.wheel(0, -10000);
    await expect.poll(async () => Number(await viewport.getAttribute("data-oldest-sequence"))).toBeLessThan(before);
  }
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); });
  const frames = await viewport.evaluate(async (element) => {
    const samples = [];
    let previous = performance.now();
    for (let index = 0; index < 40; index++) {
      element.scrollTop = (element.scrollHeight - element.clientHeight) * (-.75 + (index % 5) * .1);
      await new Promise(requestAnimationFrame);
      const now = performance.now(); samples.push(now - previous); previous = now;
    }
    await new Promise(requestAnimationFrame);
    return samples.sort((a, b) => a - b);
  });
  const bounds = await viewport.evaluate((element) => ({
    renderedItems: Number(element.dataset.renderedItems), renderedRows: Number(element.dataset.renderedRows),
    cachedItems: Number(element.dataset.cachedItems), totalItems: Number(element.dataset.totalItems),
    cachedWeight: Number(element.dataset.cachedWeight),
    badges: element.querySelectorAll(".tool-badge").length,
    heapBytes: performance.memory?.usedJSHeapSize,
  }));
  expect(bounds.badges).toBeGreaterThan(5);
  expect(bounds.badges).toBeLessThanOrEqual(512);
  expect(bounds.renderedRows).toBeGreaterThanOrEqual(bounds.badges);
  expect(bounds.renderedRows).toBeLessThan(bounds.totalItems);
  expect(bounds.cachedItems).toBeLessThanOrEqual(Math.max(2400, bounds.renderedItems));
  expect(bounds.cachedWeight).toBeLessThanOrEqual(Math.max(2400, bounds.renderedItems));
  expect(bounds.totalItems).toBeLessThanOrEqual(10000);
  await expect(page.locator(".tool-body")).toHaveCount(0);
  expect(detailRequests).toHaveLength(0);
  const index = await page.locator(".tool-badge").evaluateAll((badges) => {
    const viewport = document.querySelector("#events").getBoundingClientRect();
    return badges.findIndex((badge) => {
      const rect = badge.getBoundingClientRect();
      return rect.top > viewport.top + 20 && rect.bottom < viewport.bottom - 20;
    });
  });
  expect(index).toBeGreaterThanOrEqual(0);
  const badge = page.locator(".tool-badge").nth(index);
  const callId = await badge.evaluate((element) => element.parentElement.dataset.toolCallId);
  await badge.hover();
  await expect(page.locator("#tool-preview")).toHaveCount(0);
  expect(detailRequests).toHaveLength(0);
  const tool = page.locator(`.tool-call[data-tool-call-id="${callId}"]`);
  await badge.click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('#tool-dialog [data-tool-field="arguments"]')).toContainText("Detailed argument payload");
  expect(detailRequests).toHaveLength(1);
  await page.locator("#tool-dialog-close").click();
  await expect(page.locator(".tool-body")).toHaveCount(0);
  await tool.locator(".tool-badge").click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("Detailed output");
  expect(detailRequests).toHaveLength(1);
  expect(errors).toEqual([]);
  const metrics = {
    events: 100002, toolCalls: 50000, seedMs, openMs, ...bounds,
    scrollFrameP95Ms: frames[Math.floor(frames.length * .95)], detailRequests: detailRequests.length,
  };
  await writeFile(info.outputPath("tool-flow-performance.json"), JSON.stringify(metrics, null, 2));
  await info.attach("tool-flow-performance", { body: JSON.stringify(metrics), contentType: "application/json" });
  expect(metrics.scrollFrameP95Ms).toBeLessThan(50);
});
