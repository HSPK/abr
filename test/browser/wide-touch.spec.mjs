import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, MACHINE, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openMachine, openSidebar, openUserIndex } from "./panels.mjs";

const times = ["2026-09-15T08:00:00.000Z", "2026-09-15T09:00:00.000Z", "2026-09-15T10:00:00.000Z"];
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".overview-marker")).toHaveCount(3);
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { navigationTimes: times } });
  expect(response.ok()).toBe(true);
});

for (const viewport of [{ width: 821, height: 600 }, { width: 844, height: 390 }, { width: 1024, height: 768 }]) {
  test.describe(`wide touch at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });
    test("the rail retains touch history access without a header message button", async ({ page }, info) => {
      await login(page);
      await page.locator("#message").fill("Keep draft on wide touch.");
      await expect(page.locator("#user-index-toggle")).toHaveCount(0);
      await expect(page.locator(".conversation-heading").getByRole("button", { name: "Session actions" })).toBeVisible();
      const track = page.locator("#user-overview");
      await track.tap();
      await expect(page.locator("#user-message-rail")).toHaveClass(/is-open/);
      await expect(page.locator("#user-message-rail")).toBeInViewport({ ratio: 1 });
      await expect(page.locator("#user-index-search")).toHaveCSS("font-size", "16px");
      expect((await page.locator("#user-index-close").boundingBox()).height).toBeGreaterThanOrEqual(44);
      await page.screenshot({ path: info.outputPath("touch-history.png"), fullPage: true });
      await page.locator(".message-marker").nth(1).tap();
      await expect(page.locator(".user-anchor-active time")).toHaveAttribute("datetime", times[1]);
      await expect(page.locator("#message")).toHaveValue("Keep draft on wide touch.");
      await openMachine(page, MACHINE);
      await expect(page.locator("#machines-page")).toBeVisible();
      await expect(track).toBeHidden();
      await openSidebar(page);
      await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).tap();
      await expect(track).toBeVisible();
      await openSidebar(page);
      await page.locator(`.session-card[data-session-id="${DOCS}"]`).tap();
      await expect(track).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  });
}

test.describe("touch orientation changes", () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });
  test("rail history access survives rotation without a stuck panel", async ({ page }) => {
    await login(page);
    const reply = page.locator("#events .assistant .markdown").last();
    await expect(reply).toHaveCSS("font-size", "16px");
    await expect(page.locator("#message")).toHaveCSS("font-size", "16px");
    await expect(page.locator("#message-rich")).toHaveCSS("font-size", "16px");
    await page.locator("#message").fill("Keep draft across rotation.");
    await page.locator("#user-overview").tap();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(reply).toHaveCSS("font-size", "16px");
    await expect(page.locator("#message")).toHaveCSS("font-size", "16px");
    await expect(page.locator("#message-rich")).toHaveCSS("font-size", "16px");
    await expect(page.locator("#user-index-panel")).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#user-index-toggle")).toHaveCount(0);
    await page.locator("#user-index-close").tap();
    await expect(page.locator("#user-overview")).toBeFocused();
    await page.locator("#user-overview").tap();
    await expect(page.locator("#user-message-rail")).toHaveClass(/is-open/);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(reply).toHaveCSS("font-size", "16px");
    await expect(page.locator("#user-index-panel")).toBeInViewport({ ratio: 1 });
    await page.locator("#user-index-close").tap();
    await expect(page.locator("#user-message-rail")).not.toHaveClass(/is-open/);
    await expect(page.locator("#user-overview")).toBeVisible();
    await expect(page.locator("#message")).toHaveValue("Keep draft across rotation.");
  });
});

test("fine-pointer desktop keeps its compact toolbar", async ({ page }) => {
  await login(page);
  expect(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches)).toBe(false);
  await expect(page.locator("#user-index-toggle")).toHaveCount(0);
  await openUserIndex(page);
  await expect(page.locator(".message-marker").first()).toBeVisible();
  await page.locator("#user-index-close").click();
  await expect(page.locator("#user-overview")).toBeFocused();
});
