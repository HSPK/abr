import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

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
async function select(page, id) {
  const card = page.locator(`.session-card[data-session-id="${id}"]`);
  if (!await card.isVisible() || await card.evaluate(element => Boolean(element.closest("[inert]")))) await page.locator("#sessions-tab").click();
  await card.click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const scenario of ["45 minutes away", "extension restarted", "source temporarily unavailable"]) {
  test(`returning restores history immediately after ${scenario}`, async ({ page, request }) => {
    await login(page);
    await page.locator("#message").fill("Preserved draft");
    if (scenario === "source temporarily unavailable") {
      await control(request, "native-history", { unavailable: true });
      await expect(page.locator("#history-status-retry")).toBeVisible();
    }
    await select(page, DOCS);
    await expect(page.locator("#events")).toContainText("Documentation build");
    if (scenario === "45 minutes away") await page.evaluate(() => {
      const now = Date.now.bind(Date);
      Date.now = () => now() + 45 * 60 * 1000;
    });
    if (scenario === "extension restarted") {
      await control(request, "session", { id: PAYMENTS, patch: { generation: "fresh-generation" } });
      await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "fresh-generation");
    }
    let release, blocked = false;
    await page.route("**/api/sessions/**", async route => {
      const url = new URL(route.request().url());
      if (blocked || !url.pathname.includes("payments") || !/\/(?:events|sync)$/.test(url.pathname)) return route.continue();
      blocked = true;
      await new Promise(resolve => { release = resolve; });
      await route.continue();
    });
    try {
      await select(page, PAYMENTS);
      await expect.poll(() => typeof release).toBe("function");
      await expect(page.locator("#events")).toContainText("Retry strategy");
      await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "restored");
      await expect(page.locator("#history-loading")).toBeHidden();
      await expect(page.locator("#history-loading")).toHaveText("");
      await expect(page.locator("#history-syncing")).toHaveJSProperty("hidden", false);
      await expect(page.locator("#message")).toHaveValue("Preserved draft");
      release(); release = undefined;
      if (scenario === "source temporarily unavailable") await expect(page.locator("#history-status-retry")).toBeVisible();
      else await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
      expect((await control(request, "commands")).commands).toHaveLength(0);
    } finally { release?.(); }
  });
}

for (const width of [1440, 390]) test(`rename has only the input and actions at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const dialog = page.locator("#annotation-dialog");
  await expect(dialog).not.toContainText("Name in abr");
  await expect(dialog).not.toContainText("Leave empty to use the Copilot name.");
  await expect(dialog.getByRole("textbox", { name: "Session name", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("rename-clean.png"), animations: "disabled" });
  await page.locator("#session-name").fill("");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
});
