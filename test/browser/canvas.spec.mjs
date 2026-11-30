import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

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
      const gap = width < 820 ? 6 : 12;
      const bounds = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
        return { rail: rect("#navigation-rail"), history: rect(".history-panel"), composer: rect("#message-form"), sidebar: rect("#session-panel") };
      });
      expect(bounds.composer.top - bounds.history.bottom).toBe(gap);
      expect(bounds.composer.left).toBe(bounds.history.left);
      expect(bounds.composer.width).toBe(bounds.history.width);
      expect(bounds.history.top).toBeGreaterThanOrEqual(gap);
      if (width < 820) {
        expect(bounds.history.top - bounds.rail.bottom).toBe(gap);
        expect(bounds.history.left).toBe(bounds.rail.left);
        expect(bounds.rail.height).toBe(44);
      } else {
        expect(bounds.rail.top).toBe(bounds.history.top);
        expect(bounds.rail.bottom).toBe(bounds.composer.bottom);
        expect(bounds.history.left - bounds.sidebar.right).toBe(gap);
      }
      if (width > 820) {
        expect(bounds.sidebar.top).toBe(bounds.history.top);
        expect(bounds.sidebar.bottom).toBe(bounds.composer.bottom);
      }
      await expect(page.locator(".history-panel")).toHaveCSS("border-top-width", "1px");
      await expect(page.locator("#message-form")).toHaveCSS("border-top-width", "1px");
      await page.screenshot({ path: info.outputPath("canvas-light.png"), animations: "disabled" });
      await page.locator("#workspace-menu-toggle").click();
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await page.screenshot({ path: info.outputPath("canvas-dark.png"), animations: "disabled" });

      await page.locator("#message").fill("Keep this canvas draft.");
      await page.locator("#input-mode").click();
      if (width > 820) {
        await page.locator("#sessions-tab").click();
        await expect(page.locator("#session-panel")).toBeHidden();
        expect(await page.evaluate(() => document.querySelector(".history-panel").getBoundingClientRect().left -
          document.querySelector("#navigation-rail").getBoundingClientRect().right)).toBe(gap);
        await page.locator("#sessions-tab").click();
        await expect(page.locator("#session-panel")).toBeVisible();
        expect(await page.locator("#session-panel").evaluate((element, compact) => {
          const panel = element.getBoundingClientRect();
          const rail = document.querySelector("#navigation-rail").getBoundingClientRect();
          return compact ? panel.top === rail.bottom + 6 && panel.bottom === innerHeight - 6
            : panel.top === rail.top && panel.bottom === rail.bottom;
        }, width < 820)).toBe(true);
      }
      await page.locator("#machines-tab").click();
      await expect(page.locator("#machines-page")).toBeVisible();
      await expect(page.locator("#machines-page")).toHaveCSS("border-top-width", "1px");
      await page.screenshot({ path: info.outputPath("canvas-machines.png"), animations: "disabled" });
      await control(request, "session", { id: DOCS, patch: { activity: "waiting_input" } });
      await page.locator("#notifications-tab").click();
      await expect(page.locator(".notification-item")).toHaveCount(1);
      await page.screenshot({ path: info.outputPath("canvas-notifications.png"), animations: "disabled" });
      await page.locator("#sessions-tab").click();
      await expect(page.locator("#session-panel")).toBeVisible();
      await page.screenshot({ path: info.outputPath("canvas-sessions.png"), animations: "disabled" });
      await expect(page.locator("#session-layout-toggle,#session-table")).toHaveCount(0);
      expect(await page.locator("#session-panel").evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
      })).toBe(true);
      if (width <= 820) await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
      await page.keyboard.press("Escape");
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
    expect(await page.locator("#session-panel").evaluate((panel, maximum) => {
      const scroll = panel.querySelector(".registry-scroll");
      const bounds = panel.getBoundingClientRect();
      return bounds.height <= maximum && bounds.bottom < innerHeight && scroll.scrollHeight > scroll.clientHeight;
    }, width < 820 ? 938 : 976)).toBe(true);
    await page.locator(".registry-scroll").evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(page.locator("#more-sessions")).toBeInViewport();
  });
}
