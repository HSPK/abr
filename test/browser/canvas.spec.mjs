import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, MACHINE, PAYMENTS, expandSessionProjects } from "./fixtures.mjs";
import { openMachine, openSidebar, openWorkspaceControls } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
}

async function login(page, select = true) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await expect(page.locator("#app")).toBeVisible();
  if (select) {
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toContainText("Retry strategy");
  }
}

test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390, 320]) {
  test.describe(`workspace canvas at ${width}px`, () => {
    test.use({ viewport: { width, height: 1000 }, hasTouch: width < 820, isMobile: width < 820 });
    test("independent panels preserve navigation, session browsing and the active draft", async ({ page, request }, info) => {
      await login(page);
      const bounds = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
        return { header: rect(".conversation-heading"), history: rect(".history-panel"), composer: rect("#message-form"), sidebar: rect("#session-panel") };
      });
      expect(bounds.composer.top).toBe(bounds.history.bottom);
      expect(bounds.composer.left - bounds.history.left).toBe(bounds.history.right - bounds.composer.right);
      expect(bounds.composer.left - bounds.history.left).toBeGreaterThanOrEqual(8);
      expect(bounds.header.top).toBe(bounds.history.top);
      if (width < 820) {
        expect(bounds.history.width).toBe(width);
        expect(bounds.header.height).toBe(48);
      } else {
        expect(bounds.history.left).toBe(bounds.sidebar.right);
        expect(bounds.sidebar.top).toBe(bounds.history.top);
        expect(bounds.sidebar.bottom).toBeGreaterThan(bounds.composer.bottom);
      }
      await expect(page.locator("#message-form")).toHaveCSS("border-top-width", "1px");
      await page.screenshot({ path: info.outputPath("canvas-light.png"), animations: "disabled" });
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.getByRole("button", { name: "Close settings" }).click();
      await expect(page.locator("#message")).toBeVisible();
      await page.screenshot({ path: info.outputPath("canvas-dark.png"), animations: "disabled" });

      await page.locator("#message").fill("Keep this canvas draft.");
      await page.locator("#input-mode").click();
      if (width > 820) {
        await page.locator("#session-pin").click();
        await expect(page.locator("#session-panel")).toBeHidden();
        await expect.poll(async () => (await page.locator(".history-panel").boundingBox()).width).toBe(width);
        await page.locator("#sidebar-trigger").hover();
        await page.locator("#session-pin").click();
        await expect(page.locator("#session-panel")).toBeVisible();
        await expect.poll(async () => (await page.locator(".history-panel").boundingBox()).width).toBe(bounds.history.width);
      }
      await openMachine(page, MACHINE);
      await expect(page.locator("#machines-page")).toBeVisible();
      await page.screenshot({ path: info.outputPath("canvas-machines.png"), animations: "disabled" });
      await openSidebar(page);
      await expect(page.locator("#session-panel")).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: info.outputPath("canvas-sessions.png"), animations: "disabled" });
      await expect(page.locator("#session-layout-toggle,#session-table")).toHaveCount(0);
      expect(await page.locator("#session-panel").evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
      })).toBe(true);
      await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
      await expect(page.locator("#message")).toBeVisible();
      await expect(page.locator("#message")).toHaveValue("Keep this canvas draft.");
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  });
}

for (const width of [1440, 390]) {
  test(`a large session inventory scrolls inside its bounded canvas panel at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 1000 });
    await control(request, "reset", { manySessions: 160 });
    await login(page, false);
    expect(await page.locator("#session-panel").evaluate(panel => {
      const scroll = panel.querySelector("#session-browser .registry-scroll");
      const bounds = panel.getBoundingClientRect();
      return bounds.top >= 0 && bounds.bottom <= innerHeight && scroll.scrollHeight > scroll.clientHeight;
    })).toBe(true);
    await page.locator("#session-browser .registry-scroll").evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(page.locator("#more-sessions")).toBeInViewport();
  });
}
