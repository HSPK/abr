import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, count = 3) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator(".session-card")).toHaveCount(count);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390, 320]) {
  test.describe(`stars and filter popup at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width < 820, hasTouch: width < 820 });
    test("stars pin within the correct section without selecting a session or collapsing its project", async ({ page, request }, info) => {
      await control(request, "session", { id: DOCS, patch: { cwd: "/workspace/services/payments-api" } });
      await login(page);
      await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
      await page.locator("#message").fill("Preserve my draft");
      if (width < 820) await page.locator("#sessions-tab").click();
      const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
      const row = card.locator(".."), star = row.getByRole("button", { name: "Star session Payments API", exact: true });
      if (width > 820) {
        await page.locator("#session-search").hover();
        await expect(star).toHaveCSS("opacity", "0");
        await row.hover();
      }
      await expect(star).toHaveCSS("opacity", "1");
      await star.click();
      await expect(card).toHaveAttribute("data-starred", "true");
      await expect(row.locator(".favorite-toggle")).toHaveAttribute("aria-pressed", "true");
      await expect(card.locator(".star-marker")).toHaveCount(0);
      await page.locator("#session-search").click();
      await expect(row.locator(".favorite-toggle")).toHaveCSS("opacity", "1");
      await expect(row.locator(".icon-star")).toHaveCount(1);
      await expect(card).toHaveAttribute("aria-pressed", "false");
      const group = page.locator('.project-group[data-project="/workspace/services/payments-api"]');
      await expect(group.locator(".session-card").first()).toHaveAttribute("data-session-id", PAYMENTS);
      await group.locator(".project-heading").hover();
      await group.getByRole("button", { name: "Star project payments-api", exact: true }).click();
      await expect(page.locator(".project-group").first()).toHaveAttribute("data-project", "/workspace/services/payments-api");
      await expect(group.locator(".project-toggle")).toHaveAttribute("aria-expanded", "true");
      await expect(group.locator(".project-toggle .icon-star")).toHaveCount(0);
      await page.locator("#session-search").click();
      await expect(group.locator(".project-heading .favorite-toggle")).toHaveCSS("opacity", "1");
      await expect(page.locator("#message")).toHaveValue("Preserve my draft");
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Documentation build");
      await page.screenshot({ path: info.outputPath("starred-workspace.png"), animations: "disabled" });
      await page.reload();
      await expect(page.locator("#app")).toBeVisible();
      await expect(page.locator("#message")).toHaveValue("Preserve my draft");
      if (width < 820 && await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
      await expect(card).toHaveAttribute("data-starred", "true");
      await expect(page.locator(".project-group").first()).toHaveAttribute("data-starred", "true");
      await group.locator(".project-heading").hover();
      await group.getByRole("button", { name: "Unstar project payments-api", exact: true }).click();
      await expect(page.locator(".project-group").first()).toHaveAttribute("data-project", "/workspace/archive");
      await row.hover(); await row.getByRole("button", { name: "Unstar session Payments API", exact: true }).click();
      await expect(group.locator(".session-card").first()).toHaveAttribute("data-session-id", DOCS);
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });

    test("filter popup overlays the list, has status icons and leaves spaced chips", async ({ page }, info) => {
      await login(page);
      const before = await page.locator("#session-list").boundingBox();
      const toggle = page.locator("#filter-toggle"), popup = page.getByRole("dialog", { name: "Session filters", exact: true });
      await toggle.click(); await expect(popup).toBeVisible();
      const after = await page.locator("#session-list").boundingBox();
      expect(after.y).toBe(before.y);
      await expect(popup.locator("#status-filters button > .ui-icon")).toHaveCount(4);
      await expect(popup.locator('[data-status="all"]')).toBeFocused();
      await popup.locator('[data-status="working"]').click();
      await expect(popup).toBeHidden();
      await expect(toggle).toBeFocused();
      await expect(page.locator("#status-scope-label")).toHaveText("Working");
      const chip = await page.locator("#status-scope").boundingBox(), toolbar = await page.locator("#session-panel .sidebar-toolbar").boundingBox();
      expect(chip.y - toolbar.y - toolbar.height).toBeGreaterThanOrEqual(10);
      await toggle.click();
      await popup.locator("#reset-filters").focus(); await page.keyboard.press("Tab");
      await expect(popup.locator("#starred-filter")).toBeFocused();
      const bounds = await popup.boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(8);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 8);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(900);
      await page.screenshot({ path: info.outputPath("filters-popup.png"), animations: "disabled" });
      if (width === 1440) {
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(popup).not.toHaveCSS("background-color", "rgb(255, 255, 255)");
        await page.screenshot({ path: info.outputPath("filters-popup-dark.png"), animations: "disabled" });
      }
      await page.keyboard.press("Escape"); await expect(toggle).toBeFocused();
      await toggle.click(); await page.locator("#session-search").click(); await expect(popup).toBeHidden();
      await page.screenshot({ path: info.outputPath("active-filter-chips.png"), animations: "disabled" });
      await page.locator("#clear-status-filter").click();
      await expect(page.locator(".session-card")).toHaveCount(3);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await toggle.click();
      await page.setViewportSize({ width, height: 360 });
      await expect.poll(async () => {
        const bounds = await popup.boundingBox();
        return bounds && bounds.y + bounds.height;
      }).toBeLessThanOrEqual(352);
    });

  });
}

test("the popup remains usable from an unpinned hover-preview sidebar", async ({ page }) => {
  await login(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#session-pin").click();
  await expect(page.locator("#app")).toHaveClass(/sidebar-collapsed/);
  await page.locator("#message").hover();
  await page.locator("#sessions-tab").hover();
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
  await page.locator("#filter-toggle").click();
  const popup = page.getByRole("dialog", { name: "Session filters", exact: true });
  await popup.hover();
  await expect(popup).toBeVisible();
  await popup.locator('[data-status="working"]').click();
  await expect(page.locator("#status-scope-label")).toHaveText("Working");
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
});

test("a starred session remains in the first page after clearing a search", async ({ page, request }) => {
  await control(request, "reset", { manySessions: 150 });
  await login(page, 100);
  const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  await expect(card).toHaveCount(0);
  await page.locator("#session-search").fill(PAYMENTS);
  await expect(card).toBeVisible();
  await card.locator("..").hover();
  await card.locator("..").getByRole("button", { name: "Star session Payments API", exact: true }).click();
  await expect(card).toHaveAttribute("data-starred", "true");
  await page.locator("#session-search").fill("");
  await expect(page.locator(".session-card")).toHaveCount(100);
  await expect(card).toBeVisible();
  await expect(page.locator('.project-group[data-project="/workspace/services/payments-api"] .session-card').first()).toHaveAttribute("data-session-id", PAYMENTS);
});

test("stars synchronize between independent browser sessions and failed writes stay unchanged", async ({ page, browser, request }) => {
  await login(page);
  const other = await browser.newContext(), peer = await other.newPage();
  try {
    await login(peer);
    const row = page.locator(`.session-card[data-session-id="${DOCS}"]`).locator("..");
    await row.hover(); await row.getByRole("button", { name: "Star session Documentation build", exact: true }).click();
    await expect(peer.locator(`.session-card[data-session-id="${DOCS}"]`)).toHaveAttribute("data-starred", "true");
    await page.route("**/api/favorites", route => route.fulfill({ status: 503, json: { error: "Storage unavailable" } }));
    await row.hover(); await row.getByRole("button", { name: "Unstar session Documentation build", exact: true }).click();
    await expect(page.locator("#toast")).toContainText("Star update could not be confirmed");
    await expect(row.locator(".session-card")).toHaveAttribute("data-starred", "true");
    await page.unroute("**/api/favorites");
    const remoteRow = peer.locator(`.session-card[data-session-id="${DOCS}"]`).locator("..");
    await remoteRow.hover(); await remoteRow.getByRole("button", { name: "Unstar session Documentation build", exact: true }).click();
    await expect(row.locator(".session-card")).toHaveAttribute("data-starred", "false");
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { await other.close(); }
});

test("stars remain machine-scoped for the same project path", async ({ page, request }) => {
  await control(request, "session", { id: "22222222-2222-4222-8222-222222222222:extension:archive", patch: { cwd: "/workspace/docs" } });
  await login(page);
  const local = page.locator(`.project-group[data-machine-id="${MACHINE}"][data-project="/workspace/docs"]`);
  await local.locator(".project-heading").hover();
  await local.getByRole("button", { name: "Star project docs", exact: true }).click();
  await expect(local).toHaveAttribute("data-starred", "true");
  await expect(page.locator(`.project-group:not([data-machine-id="${MACHINE}"])[data-project="/workspace/docs"]`)).toHaveAttribute("data-starred", "false");
});
