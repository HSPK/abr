import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
test.beforeEach(async ({ request }) => { await control(request, "reset", { deferCommands: true }); });

for (const width of [1440, 390]) {
  test.describe(`live receipt reading at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width <= 820, isMobile: width <= 820 });
    for (const expanded of [true, false]) {
      test(`${expanded ? "expanded" : "collapsed"} details retain their state through delivery updates`, async ({ page, request }, info) => {
        await page.goto("/");
        await page.locator("#token").fill(TEST_TOKEN);
        await page.locator("#connect").click();
        await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
        await page.locator("#message").fill("Synthetic stable receipt.");
        await page.locator("#message").press("Enter");
        await expect(page.locator("#message")).toHaveValue("");
        const command = (await control(request, "commands")).commands[0];
        await page.locator("#delivery-panel > summary").click();
        const details = page.locator(".command-details");
        if (expanded) await details.locator("summary").click();
        await details.evaluate(element => {
          window.receiptDetailsNode = element;
          window.receiptIdentityNode = element.querySelector(".command-detail");
        });
        if (expanded) {
          await details.evaluate(element => {
            const range = document.createRange();
            range.selectNodeContents(element.querySelector(".command-detail"));
            const selection = getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
          });
        }
        const selection = expanded ? await page.evaluate(() => getSelection().toString()) : "";
        await control(request, "command-result", { commandId: command.id, status: "delivery_unknown", error: "Synthetic delivery uncertainty" });
        await expect(page.locator(".command .badge")).toHaveText("Unconfirmed");
        await expect(page.locator(".command-error")).toHaveText("Synthetic delivery uncertainty");
        expect(await details.evaluate(element => element.open)).toBe(expanded);
        expect(await details.evaluate(element => element === window.receiptDetailsNode && element.querySelector(".command-detail") === window.receiptIdentityNode)).toBe(true);
        if (expanded) {
          await expect(details.locator("summary")).toBeFocused();
          expect(await page.evaluate(() => getSelection().toString())).toBe(selection);
        }
        await control(request, "command-result", { commandId: command.id, status: "completed", output: "<b>Plain receipt output</b>" });
        await expect(page.locator(".command .badge")).toHaveText("Handled");
        await expect(page.locator(".command-error")).toHaveCount(0);
        await expect(page.locator(".command-output")).toHaveText("<b>Plain receipt output</b>");
        await expect(page.locator(".command-output b")).toHaveCount(0);
        expect(await details.evaluate(element => element.open)).toBe(expanded);
        if (expanded) expect(await page.evaluate(() => getSelection().toString())).toBe(selection);
        await page.screenshot({ path: info.outputPath("live-receipt-reading.png"), fullPage: true });
        await page.locator("#message").fill("Keep the next draft.");
        await page.getByRole("button", { name: `Dismiss receipt ${command.id}`, exact: true }).click();
        await expect(page.locator("#delivery-panel")).toBeHidden();
        await expect(page.locator("#message")).toHaveValue("Keep the next draft.");
        expect((await control(request, "commands")).commands).toHaveLength(1);
      });
    }
  });
}
