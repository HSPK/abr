import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

const title = "Long recorded workspace title ".repeat(12);
const cwd = "/workspace/" + "deeply-nested-directory/".repeat(70) + "project";
async function openInspector(page) {
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-dialog")).toBeVisible();
  await page.locator("#inspector-dialog").evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
}
test.beforeEach(async ({ request }) => {
  for (const [action, data] of [["reset", {}], ["session", { id: PAYMENTS, patch: { title, cwd } }]]) {
    const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
    expect(response.ok()).toBe(true);
  }
});
for (const viewport of [{ width: 1440, height: 800 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
  test.describe(`scrolling session details at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: viewport.width !== 1440, isMobile: viewport.width !== 1440 });
    test("metadata scrolls independently while Close and copied values stay correct", async ({ page, context }, info) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.goto("/");
      await page.locator("#token").fill(TEST_TOKEN);
      await page.locator("#connect").click();
      await expandSessionProjects(page);
      await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
      await page.locator("#message").fill("Keep draft through inspector scrolling.");
      await openInspector(page);
      const close = page.locator("#inspector-close");
      const top = (await close.boundingBox()).y;
      await expect(page.locator("#inspector-session-title")).toHaveText(title.trim());
      await expect(page.locator("#target-path")).toHaveText(cwd);
      await page.locator("#copy-session").click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(new URL(page.url()).pathname.split("/")[2]);
      expect(await page.locator("#session-inspector").evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      expect(await page.locator("#inspector-dialog").evaluate(element => element.scrollTop)).toBe(0);
      expect((await close.boundingBox()).y).toBe(top);
      await expect(close).toBeInViewport({ ratio: 1 });
      expect(await close.evaluate(button => {
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })).toBe(true);
      await page.screenshot({ path: info.outputPath("fixed-inspector-header.png"), fullPage: true });
      await page.locator("#copy-workspace").click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(cwd);
      await close.click();
      await expect(page.locator("#message")).toHaveValue("Keep draft through inspector scrolling.");
      await openInspector(page);
      expect(await page.locator("#session-inspector").evaluate(element => element.scrollTop)).toBe(0);
      await page.keyboard.press("Escape");
      await expect(page.locator("#inspector-dialog")).toBeHidden();
    });
  });
}
