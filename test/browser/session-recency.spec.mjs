import { expect, test } from "@playwright/test";
import { CONTROL_URL, DOCS, PAYMENTS, TEST_TOKEN, expandSessionProjects } from "./fixtures.mjs";

for (const width of [1440, 390]) {
  test.describe(`session history ordering at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width < 820, hasTouch: width < 820 });
    test("sorts projects and sessions, filters history age and restores manual order", async ({ page, request }) => {
      const control = async (path, data) => expect((await request.post(`${CONTROL_URL}/${path}`, {
        headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
      })).ok()).toBe(true);
      await control("reset", {});
      const cwd = "/workspace/services/payments-api";
      await control("session", { id: DOCS, patch: { cwd, historyUpdatedAt: new Date().toISOString() } });
      await control("session", { id: PAYMENTS, patch: { historyUpdatedAt: new Date(Date.now() - 8 * 86400000).toISOString() } });
      await page.goto("/");
      await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
      await expect(page.locator(".project-group")).toHaveCount(2);
      await expandSessionProjects(page);
      const group = page.locator(`.project-group[data-project="${cwd}"]`), first = group.locator(".session-card").first();
      await group.locator(`[data-session-id="${PAYMENTS}"].session-card`).press("Alt+ArrowUp");
      await expect(first).toHaveAttribute("data-session-id", PAYMENTS);
      const toggle = page.locator("#filter-toggle");
      await toggle.click();
      const choose = async (id, name) => {
        await page.locator(`#${id}`).click();
        await page.getByRole("option", { name, exact: true }).click();
      };
      await choose("session-sort", "Last updated");
      await expect(page.locator(".project-group").first()).toHaveAttribute("data-project", cwd);
      await expect(first).toHaveAttribute("data-session-id", DOCS);
      await expect(page.locator("#active-filters")).toBeHidden();
      await choose("age-filter", "Last 7 days");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await expect(first).toHaveAttribute("data-session-id", DOCS);
      await choose("age-filter", "Older than 7 days");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await expect(first).toHaveAttribute("data-session-id", PAYMENTS);
      await page.reload();
      await expect(page.locator("#session-sort")).toHaveAttribute("data-value", "updated");
      await expect(page.locator("#age-scope-label")).toHaveText("Older than 7 days");
      await page.locator("#reset-filters").click();
      await expect(page.locator(".session-card")).toHaveCount(3);
      await expect(first).toHaveAttribute("data-session-id", DOCS);
      await choose("session-sort", "Default order");
      await expect(first).toHaveAttribute("data-session-id", PAYMENTS);
    });
  });
}
