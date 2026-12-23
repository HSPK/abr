import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

const output = Array.from({ length: 120 }, (_, index) => `line ${index + 1}: Synthetic output for touch reading.`).join("\n");
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.getByRole("button", { name: /^Thought for / }).click();
  await page.locator(".tool-badge").click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
}
test.beforeEach(async ({ request }) => {
  for (const [action, data] of [
    ["reset", { toolBadges: ["bash"] }],
    ["events", { type: "tool.execution_complete", data: { toolCallId: "badge-0", success: true, output, detailsCaptured: true } }],
  ]) {
    const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
    expect(response.ok()).toBe(true);
  }
});

for (const viewport of [{ width: 844, height: 390 }, { width: 1024, height: 390 }, { width: 1024, height: 768 }]) {
  test.describe(`touch detail at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });
    test("reading actions stay touch-sized while find, copy and save preserve complete output", async ({ page, context }, info) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await login(page);
      const field = page.locator('#tool-dialog [data-tool-field="output"]');
      const find = field.getByRole("button", { name: "Find in output", exact: true });
      expect((await find.boundingBox()).height).toBeGreaterThanOrEqual(44);
      await find.tap();
      await page.locator("#tool-find-input").fill("line");
      await page.locator("#tool-find-next").tap();
      await expect(page.locator("#tool-find-count")).toHaveText("2 / 120");
      await page.locator("#tool-find-previous").tap();
      await expect(page.locator("#tool-find-count")).toHaveText("1 / 120");
      await field.getByRole("button", { name: "Copy output", exact: true }).tap();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(output);
      const download = page.waitForEvent("download");
      await field.getByRole("button", { name: "Save output as text", exact: true }).tap();
      expect((await download).suggestedFilename()).toMatch(/-output\.txt$/);
      const buttons = page.locator("#tool-dialog button:visible");
      for (const button of await buttons.all()) {
        const box = await button.boundingBox();
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
      await expect(page.locator("#tool-find-input")).toHaveCSS("font-size", "16px");
      const pre = field.locator("pre");
      expect(await pre.evaluate(element => element.clientHeight)).toBeGreaterThanOrEqual(viewport.height <= 500 ? 120 : 200);
      await expect(page.locator("#tool-dialog")).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("touch-reading-controls.png"), fullPage: true });
      await page.locator("#tool-find-close").tap();
      await expect(field.locator("pre")).toHaveText(output);
      await page.locator("#tool-dialog-close").tap();
      await expect(page.locator("#tool-dialog")).toBeHidden();
    });
  });
}

test("fine-pointer desktop detail controls keep their compact sizing", async ({ page }) => {
  await login(page);
  const field = page.locator('#tool-dialog [data-tool-field="output"]');
  await field.getByRole("button", { name: "Find in output", exact: true }).click();
  expect((await field.getByRole("button", { name: "Copy output", exact: true }).boundingBox()).height).toBe(28);
  await expect(page.locator("#tool-find-input")).toHaveCSS("font-size", "14px");
});
