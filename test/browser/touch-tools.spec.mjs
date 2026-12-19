import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#events .tool-toggle").click();
  await page.locator("#events").press("End");
  await expect(page.locator('.tool-call[data-tool-call-id="dense-319"]')).toBeVisible();
}
async function geometry(page) {
  return page.locator("#events").evaluate(viewport => {
    const wrappers = [...viewport.querySelectorAll(".virtual-item:has(> .tool-call)")];
    const calls = wrappers.map(wrapper => wrapper.querySelector(".tool-call").getBoundingClientRect());
    const badges = wrappers.map(wrapper => wrapper.querySelector(".tool-badge").getBoundingClientRect());
    return {
      width: Math.min(...badges.map(rect => rect.width)),
      height: Math.min(...badges.map(rect => rect.height)),
      error: Math.max(...wrappers.map((wrapper, index) => Math.abs(wrapper.getBoundingClientRect().height -
        calls[index].height - parseFloat(wrapper.style.paddingTop) - parseFloat(wrapper.style.paddingBottom)))),
      tail: viewport.getBoundingClientRect().bottom - calls.at(-1).bottom,
      bottom: -viewport.scrollTop,
      scrollable: viewport.scrollHeight > viewport.clientHeight + 1,
      oldest: Number(viewport.dataset.oldestSequence),
    };
  });
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { denseTools: 320, toolTail: true } });
  expect(response.ok()).toBe(true);
});

for (const viewport of [{ width: 1440, height: 1000 }, { width: 844, height: 390 }, { width: 1024, height: 768 }, { width: 390, height: 844 }, { width: 320, height: 844 }]) {
  test.describe(`touch tool geometry at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });
    test("short and long capsules keep desktop sizing with exact wrapping and reachable tail", async ({ page }, info) => {
      await login(page);
      const tailGap = viewport.width <= 1024 ? 16 : 28;
      await expect.poll(async () => (await geometry(page)).height).toBe(28);
      await expect.poll(async () => {
        const current = await geometry(page);
        return current.scrollable ? Math.abs(current.tail - tailGap) < 1 : current.oldest === 1 && current.tail >= tailGap - 1;
      }).toBe(true);
      const before = await geometry(page);
      expect(before.width).toBeGreaterThan(44);
      expect(before.error).toBeLessThan(1);
      if (before.scrollable) expect(Math.abs(before.tail - tailGap)).toBeLessThan(1);
      else expect(before.tail).toBeGreaterThanOrEqual(tailGap - 1);
      expect(before.bottom).toBeLessThanOrEqual(1);
      await page.locator("#events .tool-badge").last().tap();
      await expect(page.locator("#tool-dialog")).toBeVisible();
      await page.locator("#tool-dialog-close").click();
      await expect.poll(async () => {
        const current = await geometry(page);
        return current.scrollable ? Math.abs(current.tail - tailGap) < 1 : current.tail >= tailGap - 1;
      }).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("touch-capsules.png"), fullPage: true });
    });
  });
}

test("fine-pointer desktop keeps compact capsule geometry", async ({ page }) => {
  await login(page);
  await expect.poll(async () => (await geometry(page)).height).toBe(28);
  expect((await geometry(page)).width).toBeGreaterThan(44);
});

test("touch capability and screen density do not change the same desktop capsule", async ({ browser, baseURL }) => {
  const measurements = [];
  for (const options of [{ hasTouch: false, deviceScaleFactor: 1 }, { hasTouch: true, deviceScaleFactor: 1 }, { hasTouch: true, deviceScaleFactor: 2 }]) {
    const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 1000 }, ...options });
    try {
      const page = await context.newPage();
      await login(page);
      await page.evaluate(async () => { await document.fonts.ready; });
      measurements.push(await page.locator('.tool-call[data-tool-call-id="dense-319"] .tool-badge').evaluate(element => {
        const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
        return { width: rect.width, height: rect.height, font: style.font, padding: style.padding };
      }));
    } finally { await context.close(); }
  }
  expect(measurements[1]).toEqual(measurements[0]);
  expect(measurements[2]).toEqual(measurements[0]);
});

test("input capability changes do not enlarge capsules or move the visible reading anchor", async ({ page, context }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await login(page);
  const viewport = page.locator("#events");
  await viewport.hover();
  await page.mouse.wheel(0, -300);
  await expect.poll(() => viewport.evaluate(element => -element.scrollTop)).toBeGreaterThan(100);
  const anchor = await viewport.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const tool = [...element.querySelectorAll(".tool-call")].find(item => item.getBoundingClientRect().bottom > top);
    return { id: tool.dataset.toolCallId, offset: tool.getBoundingClientRect().top - top };
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  expect(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches)).toBe(true);
  const tool = page.locator(`.tool-call[data-tool-call-id="${anchor.id}"]`);
  await expect(tool.locator(".tool-badge")).toHaveCSS("height", "28px");
  await expect.poll(() => tool.evaluate((element, previous) =>
    Math.abs(element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top - previous), anchor.offset)).toBeLessThan(1);
  expect((await geometry(page)).error).toBeLessThan(1);
  await cdp.detach();
});
