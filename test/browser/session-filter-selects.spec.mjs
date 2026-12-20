import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, MACHINE_HOSTNAME, OTHER_MACHINE, OTHER_MACHINE_HOSTNAME } from "./fixtures.mjs";
import { chooseSessionFilter, openSidebar } from "./panels.mjs";

async function annotate(request, id, tags, revision = 0) {
  const response = await request.put(`/api/sessions/${encodeURIComponent(id)}/annotations`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { name: "", tags, revision },
  });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft while filtering");
  await openSidebar(page);
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect(response.ok()).toBe(true);
  await annotate(request, PAYMENTS, ["release", "work"]);
  await annotate(request, DOCS, ["docs", "work"]);
});
for (const width of [1440, 390, 320]) {
  test.describe(`styled session dropdowns at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width < 820, hasTouch: width < 820 });
    test("nested machine and tag menus retain filters, keyboard behavior and refresh state", async ({ page }, info) => {
      await login(page);
      await page.locator("#filter-toggle").click();
      const parent = page.getByRole("dialog", { name: "Session filters", exact: true });
      await expect(page.locator("select#machine-filter, select#tag-filter")).toHaveCount(0);
      if (width < 820) {
        const sidebar = await page.locator("#session-panel").boundingBox();
        const popup = await parent.boundingBox();
        expect(popup.x - sidebar.x).toBeCloseTo(sidebar.x + sidebar.width - popup.x - popup.width, 0);
      }
      const rows = await parent.locator(".select-control-trigger").evaluateAll(buttons => buttons.map(button => {
        const value = button.firstElementChild;
        const rect = button.getBoundingClientRect();
        return { y: rect.y, height: rect.height, clipped: value.scrollWidth > value.clientWidth };
      }));
      expect(rows).toHaveLength(4);
      for (const [index, row] of rows.entries()) {
        expect(row.clipped).toBe(false);
        expect(row.height).toBe(rows[0].height);
        if (index) expect(row.y).toBeGreaterThanOrEqual(rows[index - 1].y + row.height);
      }
      await expect(parent.locator("#reset-filters")).toBeHidden();
      await page.screenshot({ path: info.outputPath("session-filter-rows.png"), animations: "disabled" });
      await page.locator("#machine-filter").click();
      const machineList = page.getByRole("listbox", { name: "Filter by machine" });
      await expect(machineList).toBeVisible();
      await expect(machineList.locator(`[data-value="${MACHINE}"]`)).toHaveText(MACHINE_HOSTNAME);
      await expect(machineList.locator(`[data-value="${OTHER_MACHINE}"]`)).toHaveText(OTHER_MACHINE_HOSTNAME);
      const menu = page.locator(".session-filter-select-menu");
      const bounds = await menu.boundingBox();
      expect(bounds.width).toBeCloseTo((await page.locator("#machine-filter").boundingBox()).width, 0);
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      await expect(menu).toHaveCSS("border-radius", "8px");
      await page.screenshot({ path: info.outputPath("machine-dropdown.png"), animations: "disabled" });
      await machineList.locator(`[data-value="${MACHINE}"]`).click();
      await expect(parent).toBeVisible();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", MACHINE);
      await expect(page.locator("#machine-filter")).toHaveText(MACHINE_HOSTNAME);
      await expect(page.locator("#machine-scope-label")).toHaveText(MACHINE_HOSTNAME);
      await expect(page.locator(".session-card")).toHaveCount(2);
      await chooseSessionFilter(page, "tag", "work");
      await expect(parent).toBeVisible();
      await page.locator("#tag-filter").click();
      const tags = page.getByRole("listbox", { name: "Filter by tag" });
      await expect(tags.getByRole("option", { name: "work", exact: true })).toHaveAttribute("aria-selected", "true");
      const tagBounds = await menu.boundingBox();
      expect(tagBounds.x).toBeGreaterThanOrEqual(0);
      expect(tagBounds.x + tagBounds.width).toBeLessThanOrEqual(width);
      if (width === 1440) await page.emulateMedia({ colorScheme: "dark" });
      await page.screenshot({ path: info.outputPath("tag-dropdown.png"), animations: "disabled" });
      await tags.getByRole("option", { name: "work", exact: true }).click();
      await expect(page.locator("#tag-filter")).toHaveAttribute("data-value", "work");
      await chooseSessionFilter(page, "tag", "release");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await page.locator("#machine-filter").press("ArrowDown");
      await expect(machineList).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(machineList).toBeHidden(); await expect(parent).toBeVisible();
      await expect(page.locator("#machine-filter")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(parent).toBeHidden(); await expect(page.locator("#filter-toggle")).toBeFocused();
      await page.reload();
      await expect(page.locator("#app")).toBeVisible();
      await expect(page.locator("#message")).toHaveValue("Keep this draft while filtering");
      if (width < 820 && await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", MACHINE);
      await expect(page.locator("#tag-filter")).toHaveAttribute("data-value", "release");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await page.locator("#filter-toggle").click(); await page.locator("#reset-filters").click();
      await expect(parent.locator('[data-status="all"]')).toBeFocused();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", "all");
      await expect(page.locator("#tag-filter")).toHaveAttribute("data-value", "");
      await expect(page.locator(".session-card")).toHaveCount(3);
      await page.locator("#machine-filter").click();
      await page.locator("#navigation-rail > span").last().click();
      await expect(parent).toBeHidden(); await expect(machineList).toBeHidden();
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
    });
  });
}

test("removed tags clear their filter and remove the custom selector without leaving a floating menu", async ({ page, request }) => {
  await login(page);
  await chooseSessionFilter(page, "tag", "release");
  await page.locator("#tag-filter").click();
  await annotate(request, PAYMENTS, [], 1); await annotate(request, DOCS, [], 1);
  await expect(page.locator("#tag-filter")).toHaveCount(0);
  await expect(page.getByRole("listbox", { name: "Filter by tag" })).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Session filters", exact: true })).toBeVisible();
  await expect(page.locator("#tag-scope")).toBeHidden();
  await expect(page.locator(".session-card")).toHaveCount(3);
});

test("dropdown option clicks do not close an unpinned sidebar preview", async ({ page }) => {
  await login(page); await page.locator("#session-pin").click();
  await expect(page.locator("#app")).toHaveClass(/sidebar-collapsed/);
  await page.locator("#message").hover(); await page.locator("#sidebar-trigger").hover();
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
  await page.locator("#filter-toggle").click(); await page.locator("#tag-filter").click();
  await page.getByRole("option", { name: "work", exact: true }).click();
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
  await expect(page.locator("#tag-filter")).toHaveAttribute("data-value", "work");
  await expect(page.getByRole("dialog", { name: "Session filters", exact: true })).toBeVisible();
});
