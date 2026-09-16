import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#events").press("End");
  await expect(page.locator('.tool-call[data-tool-call-id="dense-319"]')).toBeVisible();
}
async function geometry(page) {
  return page.locator("#events").evaluate(viewport => {
    const wrappers = [...viewport.querySelectorAll(".virtual-inline")];
    const badges = wrappers.map(wrapper => wrapper.querySelector(".tool-badge").getBoundingClientRect());
    return {
      width: Math.min(...badges.map(rect => rect.width)),
      height: Math.min(...badges.map(rect => rect.height)),
      error: Math.max(...wrappers.map((wrapper, index) => Math.abs(wrapper.getBoundingClientRect().height -
        badges[index].height - parseFloat(wrapper.style.paddingTop) - parseFloat(wrapper.style.paddingBottom)))),
      tail: viewport.getBoundingClientRect().bottom - badges.at(-1).bottom,
      bottom: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
    };
  });
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { denseTools: 320, toolTail: true } });
  expect(response.ok()).toBe(true);
});

for (const viewport of [{ width: 844, height: 390 }, { width: 1024, height: 768 }, { width: 390, height: 844 }, { width: 320, height: 844 }]) {
  test.describe(`touch tool geometry at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });
    test("short and long capsule targets remain touch-sized with exact wrapping and reachable tail", async ({ page }, info) => {
      await login(page);
      await expect.poll(async () => (await geometry(page)).height).toBe(44);
      const before = await geometry(page);
      expect(before.width).toBeGreaterThanOrEqual(44);
      expect(before.error).toBeLessThan(1);
      expect(Math.abs(before.tail - 36)).toBeLessThan(1);
      expect(before.bottom).toBeLessThanOrEqual(1);
      await page.locator("#events .tool-badge").last().tap();
      await expect(page.locator("#tool-dialog")).toBeVisible();
      await page.locator("#tool-dialog-close").click();
      await expect.poll(async () => Math.abs((await geometry(page)).tail - 36)).toBeLessThan(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("touch-capsules.png"), fullPage: true });
    });
  });
}

test("fine-pointer desktop keeps compact capsule geometry", async ({ page }) => {
  await login(page);
  await expect.poll(async () => (await geometry(page)).height).toBe(28);
  expect((await geometry(page)).width).toBeLessThan(44);
});

test("input capability changes remeasure capsules without losing the visible reading anchor", async ({ page, context }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await login(page);
  const viewport = page.locator("#events");
  await viewport.hover();
  await page.mouse.wheel(0, -300);
  await expect.poll(() => viewport.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeGreaterThan(100);
  const anchor = await viewport.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const tool = [...element.querySelectorAll(".tool-call")].find(item => item.getBoundingClientRect().bottom > top);
    return { id: tool.dataset.toolCallId, offset: tool.getBoundingClientRect().top - top };
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  expect(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches)).toBe(true);
  const tool = page.locator(`.tool-call[data-tool-call-id="${anchor.id}"]`);
  await expect(tool.locator(".tool-badge")).toHaveCSS("min-height", "44px");
  await expect.poll(() => tool.evaluate((element, previous) =>
    Math.abs(element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top - previous), anchor.offset)).toBeLessThan(1);
  expect((await geometry(page)).error).toBeLessThan(1);
  await cdp.detach();
});
