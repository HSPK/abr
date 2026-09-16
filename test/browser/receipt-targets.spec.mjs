import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, OTHER_MACHINE, MACHINE_HOSTNAME, OTHER_MACHINE_HOSTNAME } from "./fixtures.mjs";

const OTHER = `${OTHER_MACHINE}:extension:archive`;
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
}
async function submit(page, id, count) {
  await page.locator(`.session-card[data-session-id="${id}"]`).click();
  await page.locator("#message").fill("Synthetic receipt target.");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
  await expect(page.locator("#delivery-count")).toHaveText(String(count));
}
test.beforeEach(async ({ request }) => {
  await control(request, "reset");
  await control(request, "session", { id: OTHER, patch: { title: "Payments API", connected: true, activity: "running" } });
});

for (const width of [1440, 390, 320]) {
  test.describe(`receipt target identity at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width <= 820, isMobile: width <= 820 });
    test("same-name session receipts retain distinct targets without changing the current draft", async ({ page, request }, info) => {
      await login(page);
      await submit(page, PAYMENTS, 1);
      if (width <= 820) await page.locator("#sidebar-toggle").click();
      await submit(page, OTHER, 2);
      await page.locator("#delivery-panel > summary").click();
      const summaries = page.locator(".command-details > summary");
      await expect(summaries.nth(0)).toContainText(OTHER_MACHINE_HOSTNAME);
      await expect(summaries.nth(1)).toContainText(MACHINE_HOSTNAME);
      await expect(summaries.nth(0)).toContainText("22222222");
      await expect(summaries.nth(1)).toContainText("11111111");
      await page.locator("#message").fill("Keep the current machine draft.");
      await summaries.first().click();
      const details = page.locator(".command-details").first();
      await expect(details).toContainText(`Session ${OTHER}`);
      await expect(details).toContainText(`Generation generation-1`);
      await expect(details).toContainText(OTHER_MACHINE);
      await page.screenshot({ path: info.outputPath("receipt-target-details.png"), fullPage: true });
      const commands = (await control(request, "commands")).commands;
      expect(commands.map(command => command.sessionId)).toEqual([PAYMENTS, OTHER]);
      await page.getByRole("button", { name: `Dismiss receipt ${commands[1].id}`, exact: true }).click();
      await expect(page.locator("#delivery-count")).toHaveText("1");
      await expect(page.locator(".command-details > summary")).toContainText(MACHINE_HOSTNAME);
      await expect(page.locator("#message")).toHaveValue("Keep the current machine draft.");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  });
}

test("late receipt results use the hostname captured at submission rather than the renamed registry", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await control(request, "session", { id: OTHER, patch: { title: "Payments API", connected: true, activity: "running" } });
  await login(page);
  await submit(page, OTHER, 1);
  const command = (await control(request, "commands")).commands[0];
  await control(request, "machine", { id: OTHER_MACHINE, connected: true, hostname: "renamed-review-host" });
  await control(request, "command-result", { commandId: command.id, status: "accepted" });
  await expect(page.locator(".command .badge")).toHaveText("Accepted");
  await expect(page.locator(".command-details > summary")).toContainText(OTHER_MACHINE_HOSTNAME);
  await expect(page.locator(".command-details > summary")).not.toContainText("renamed-review-host");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("missing reported machine names are not guessed from session titles", async ({ page }) => {
  await page.route("**/api/sessions", async route => {
    const response = await route.fetch();
    const data = await response.json();
    delete data.machines.find(machine => machine.id === OTHER_MACHINE).hostname;
    await route.fulfill({ response, json: data });
  });
  await login(page);
  await submit(page, OTHER, 1);
  await expect(page.locator(".command-details > summary")).toContainText("Unnamed machine");
  await expect(page.locator(".command-details > summary")).toContainText("22222222");
});
