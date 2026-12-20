import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

test.beforeEach(async ({ request }) => {
  const reset = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect(reset.ok()).toBe(true);
  for (const target of [{ kind: "session", sessionId: PAYMENTS }, { kind: "project", machineId: MACHINE, cwd: "/workspace/docs" }]) {
    const response = await request.put("/api/favorites", {
      headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { target, starred: true },
    });
    expect(response.ok()).toBe(true);
  }
});
for (const width of [1440, 390, 320]) {
  test.describe(`compact starred filter at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width < 820, hasTouch: width < 820 });
    test("yellow stars and compact filters preserve the draft and exclude merely starred projects", async ({ page }, info) => {
      await page.goto("/");
      await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
      await expandSessionProjects(page);
      await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
      await page.locator("#message").fill("Keep this draft");
      await openSidebar(page);
      const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
      async function yellow(marker) {
        const rgb = (await marker.evaluate(element => getComputedStyle(element).color)).match(/\d+/g).map(Number);
        expect(rgb[0]).toBeGreaterThan(rgb[1]);
        expect(rgb[1]).toBeGreaterThan(rgb[2] * 2);
      }
      await yellow(card.locator("..").locator(".favorite-toggle"));
      await expect(page.locator(".project-heading .favorite-toggle")).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("yellow-stars.png"), animations: "disabled" });
      await page.locator("#filter-toggle").click();
      const popup = page.getByRole("dialog", { name: "Session filters", exact: true });
      const rows = await popup.locator("#status-filters button").evaluateAll(buttons => buttons.map(button => {
        const rect = button.getBoundingClientRect(); return { x: rect.x, y: rect.y };
      }));
      expect(rows[0].y).toBe(rows[1].y); expect(rows[2].y).toBe(rows[3].y);
      expect(rows[2].y).toBeGreaterThan(rows[0].y);
      expect(await popup.locator(".filter-status-label").evaluateAll(labels =>
        labels.every(label => label.scrollWidth <= label.clientWidth))).toBe(true);
      expect((await popup.locator("#status-filters").boundingBox()).height).toBeLessThanOrEqual(80);
      expect((await popup.boundingBox()).height).toBeLessThanOrEqual(260);
      await popup.locator("#starred-filter").click();
      await expect(popup.locator("#starred-filter")).toHaveAttribute("aria-pressed", "true");
      await expect(popup.locator("#filter-all")).toHaveText("1");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await expect(card).toBeVisible();
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Documentation build");
      await page.screenshot({ path: info.outputPath("compact-star-filter.png"), animations: "disabled" });
      if (width === 1440) {
        await page.emulateMedia({ colorScheme: "dark" });
        await yellow(card.locator("..").locator(".favorite-toggle"));
        await page.screenshot({ path: info.outputPath("compact-star-filter-dark.png"), animations: "disabled" });
      }
      await popup.locator('[data-status="working"]').click();
      await expect(page.locator("#starred-scope-label")).toHaveText("Starred");
      await expect(page.locator("#filter-toggle")).toHaveAttribute("aria-label", "Filter sessions (2 active)");
      await page.reload();
      await expect(page.locator("#app")).toBeVisible();
      await expect(page.locator("#message")).toHaveValue("Keep this draft");
      if (width < 820 && await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
      await expect(page.locator("#starred-scope-label")).toHaveText("Starred");
      await expect(page.locator("#status-scope-label")).toHaveText("Working");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await page.locator("#filter-toggle").click();
      await popup.locator('[data-status="offline"]').click();
      await expect(page.locator("#no-sessions")).toBeVisible();
      await page.locator("#clear-status-filter").click();
      await expect(page.locator(".session-card")).toHaveCount(1);
      await page.locator("#clear-starred-filter").click();
      await expect(page.locator(".session-card")).toHaveCount(3);
      await page.locator("#filter-toggle").click(); await popup.locator("#starred-filter").click();
      await popup.locator("#reset-filters").click();
      await expect(popup.locator("#starred-filter")).toHaveAttribute("aria-pressed", "false");
      await expect(page.locator("#active-filters")).toBeHidden();
      await expect(page.locator(".session-card")).toHaveCount(3);
      await expect(page.locator("#message")).toHaveValue("Keep this draft");
    });
  });
}
