import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, REVIEW } from "./fixtures.mjs";

const times = ["2026-09-15T08:00:00.000Z", "2026-09-15T09:00:00.000Z", "2026-09-15T10:00:00.000Z"];
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".message-marker")).toHaveCount(3);
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { navigationTimes: times } });
  expect(response.ok()).toBe(true);
});

for (const viewport of [{ width: 821, height: 600 }, { width: 844, height: 390 }, { width: 1024, height: 768 }]) {
  test.describe(`wide touch at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });
    test("the toolbar exposes touch-sized history access without changing session/draft state", async ({ page }, info) => {
      await login(page);
      await page.locator("#message").fill("Keep draft on wide touch.");
      const toggle = page.locator("#user-index-toggle");
      await expect(toggle).toBeVisible();
      await expect(page.locator("#conversation-controls #user-index-toggle")).toBeVisible();
      const bounds = await toggle.boundingBox();
      expect(bounds.width).toBeGreaterThanOrEqual(44);
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      await toggle.tap();
      await expect(page.locator("#user-message-rail")).toHaveClass(/is-open/);
      await expect(page.locator("#user-message-rail")).toBeInViewport({ ratio: 1 });
      expect((await page.locator("#user-index-close").boundingBox()).height).toBeGreaterThanOrEqual(44);
      await page.screenshot({ path: info.outputPath("touch-history.png"), fullPage: true });
      await page.locator(".message-marker").nth(1).tap();
      await expect(page.locator(".user-anchor-active time")).toHaveAttribute("datetime", times[1]);
      await expect(page.locator("#message")).toHaveValue("Keep draft on wide touch.");
      await page.locator("#machines-tab").tap();
      await expect(toggle).toBeHidden();
      await page.locator("#sessions-tab").tap();
      await expect(toggle).toBeVisible();
      await page.locator(`.session-card[data-session-id="${REVIEW}"]`).tap();
      await expect(toggle).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  });
}

test.describe("touch orientation changes", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });
  test("history access moves between toolbar and menu without a stuck panel", async ({ page }) => {
    await login(page);
    await page.locator("#message").fill("Keep draft across rotation.");
    await page.locator("#user-index-toggle").tap();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator("#user-message-rail")).not.toHaveClass(/is-open/);
    await page.locator("#workspace-menu-toggle").tap();
    await expect(page.locator("#menu-actions #user-index-toggle")).toBeVisible();
    await page.locator("#user-index-toggle").tap();
    await expect(page.locator("#user-message-rail")).toHaveClass(/is-open/);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.locator("#user-message-rail")).not.toHaveClass(/is-open/);
    await expect(page.locator("#conversation-controls #user-index-toggle")).toBeVisible();
    await expect(page.locator("#message")).toHaveValue("Keep draft across rotation.");
  });
});

test("fine-pointer desktop keeps its compact toolbar", async ({ page }) => {
  await login(page);
  expect(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches)).toBe(false);
  await expect(page.locator("#user-index-toggle")).toBeHidden();
  await expect(page.locator(".message-marker").first()).toBeVisible();
});
