import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, MACHINE } from "./fixtures.mjs";
import { openSidebar, openWorkspaceControls, chooseSessionFilter, sidebarAction } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}

async function combinedFilters(page) {
  await openSidebar(page);
  await sidebarAction(page, "sessions", "Search sessions");
  await expect(page.locator("#session-search")).toBeFocused();
  await page.locator("#session-search").fill("workspace");
  await chooseSessionFilter(page, "status", "working");
  await expect(page.locator("#registry-options")).toBeHidden();
  await chooseSessionFilter(page, "age", "recent");
  await chooseSessionFilter(page, "machine", MACHINE);
  await page.locator("#starred-filter").click();
  await page.keyboard.press("Escape");
  await expect(page.locator("#registry-options")).toBeHidden();
}

test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390, 320]) {
  test.describe(`active session filters at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("chips expose and independently remove criteria without changing the draft or target", async ({ page, request }, info) => {
      await login(page);
      await page.locator("#message").fill("Keep the current Payments draft.");
      await page.locator("#input-mode").click();
      await combinedFilters(page);
      const filters = page.getByRole("group", { name: "Active session filters", exact: true });
      const clear = name => filters.getByRole("button", { name: `Clear ${name} filter`, exact: true });
      const chips = page.locator("#active-filters .active-filter-chip:visible");
      await expect(chips).toHaveCount(4);
      await expect(filters.getByRole("button")).toHaveCount(4);
      await expect(page.locator("#status-scope-label")).toHaveText("Working");
      await expect(page.locator("#age-scope-label")).toHaveText("Last 7 days");
      if (width > 820) await page.locator("#clear-machine-filter").hover();
      await expect(page.locator("#machine-scope")).not.toHaveAttribute("title");
      await expect(page.locator("#clear-machine-filter")).not.toHaveAttribute("title");
      await expect(page.locator("#starred-scope-label")).toHaveText("Starred");
      await expect(page.locator("#filter-toggle")).toHaveAttribute("aria-label", "Filter sessions (4 active)");
      await expect(page.locator("#no-sessions")).toBeVisible();
      await expect(page.locator("#active-filters")).toHaveCSS("overscroll-behavior-y", "none");
      expect(await page.locator("#active-filters").evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(210);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width <= 820) {
        for (const chip of await chips.all()) expect((await chip.boundingBox()).height).toBeGreaterThanOrEqual(44);
      }
      await page.screenshot({ path: info.outputPath("active-filters-light.png") });
      await clear("age").press("Enter");
      await expect(page.locator("#filter-toggle")).toBeFocused();
      await expect(page.locator("#starred-filter")).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", MACHINE);
      await expect(chips).toHaveCount(3);
      await clear("starred").click();
      await expect(page.locator(".session-card")).toHaveCount(1);
      await expect(chips).toHaveCount(2);
      await clear("status").click();
      await expect(page.locator(".session-card")).toHaveCount(2);
      await expect(chips).toHaveCount(1);
      await clear("machine").click();
      await expect(page.locator(".session-card")).toHaveCount(3);
      await expect(page.locator("#active-filters")).toBeHidden();
      await expect(page.locator("#session-search")).toHaveValue("workspace");
      await expect(page.locator("#message")).toHaveValue("Keep the current Payments draft.");
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
      await expect(page.locator("#session-browser")).toBeVisible();
      await combinedFilters(page);
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.getByLabel("Close settings").click();
      await openSidebar(page);
      await expect(chips).toHaveCount(4);
      await page.screenshot({ path: info.outputPath("active-filters-dark.png") });
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });
  });
}

test("clearing the starred chip respects the selected age and sort order", async ({ page }) => {
  await login(page);
  await page.locator("#filter-toggle").click();
  await page.locator("#session-sort").click();
  await page.getByRole("option", { name: "Last updated" }).click();
  await chooseSessionFilter(page, "age", "older");
  await page.locator("#starred-filter").click();
  await page.keyboard.press("Escape");
  await expect(page.locator("#registry-options")).toBeHidden();
  await page.locator("#clear-starred-filter").click();
  await expect(page.locator("#starred-filter")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#age-scope-label")).toHaveText("Older than 7 days");
  await page.locator("#clear-age-filter").click();
  await expect(page.locator("#session-sort")).toHaveAttribute("data-value", "updated");
  await expect(page.locator(".session-card")).toHaveCount(3);
  await expect(page.locator("#active-filters")).toBeHidden();
});

test("chips reflect criteria through live result changes, reset and sign-out", async ({ page, request }) => {
  await login(page);
  await chooseSessionFilter(page, "status", "working");
  await page.keyboard.press("Escape");
  await expect(page.locator("#status-scope-label")).toHaveText("Working");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(page.locator("#no-sessions")).toBeVisible();
  await expect(page.locator("#status-scope")).toBeVisible();
  await page.locator("#clear-status-filter").click();
  await expect(page.locator(".session-card")).toHaveCount(3);
  await combinedFilters(page);
  await page.locator("#filter-toggle").click();
  await page.locator("#reset-filters").click();
  await expect(page.locator("#active-filters")).toBeHidden();
  await page.keyboard.press("Escape");
  await combinedFilters(page);
  await openWorkspaceControls(page);
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#active-filters")).toBeHidden();
  for (const name of ["status", "age", "machine", "starred"]) {
    await expect(page.locator(`#${name}-scope-label`)).toBeEmpty();
  }
});
