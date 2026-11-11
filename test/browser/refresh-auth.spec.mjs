import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft while restoring authentication.");
}
async function watchLogin(page) {
  await page.addInitScript(() => {
    window.__loginShown = false;
    const observer = new MutationObserver(() => {
      const screen = document.getElementById("auth-screen");
      if (screen && !screen.hidden && screen.getClientRects().length) window.__loginShown = true;
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true });
  });
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect(response.ok()).toBe(true);
});

for (const width of [1440, 390]) test(`refresh never exposes the login form while restoring a valid session at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await watchLogin(page);
  let releaseAuth, releaseInventory;
  let holdInventory = true;
  await page.route("**/api/auth/session", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { releaseAuth = resolve; });
    await route.fulfill({ response });
  });
  await page.route("**/api/sessions", async route => {
    if (!holdInventory) { await route.continue(); return; }
    holdInventory = false;
    const response = await route.fetch();
    await new Promise(resolve => { releaseInventory = resolve; });
    await route.fulfill({ response });
  });
  try {
    await page.reload();
    await expect.poll(() => typeof releaseAuth).toBe("function");
    await expect(page.locator("#auth-restore")).toBeVisible();
    await expect(page.locator("#auth-screen")).toBeHidden();
    await expect(page.locator("#token")).toBeHidden();
    await expect(page.locator("#app")).toBeHidden();
    await page.screenshot({ path: info.outputPath("restoring-session.png"), animations: "disabled" });
    releaseAuth(); releaseAuth = undefined;
    await expect.poll(() => typeof releaseInventory).toBe("function");
    await expect(page.locator("#auth-restore")).toBeVisible();
    await expect(page.locator("#auth-screen")).toBeHidden();
    releaseInventory(); releaseInventory = undefined;
    await expect(page.locator("#app")).toBeVisible();
    await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
    await expect(page.locator("#auth-restore")).toBeHidden();
    expect(await page.evaluate(() => window.__loginShown)).toBe(false);
  } finally { releaseAuth?.(); releaseInventory?.(); }
});

test("a temporary session-check failure retries without asking for the token again", async ({ page }) => {
  await login(page);
  await watchLogin(page);
  let attempts = 0;
  await page.route("**/api/auth/session", route => ++attempts === 1
    ? route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }) : route.continue());
  await page.reload();
  await expect(page.locator("#auth-restore .auth-restore-error")).toBeVisible();
  await expect(page.locator("#auth-screen")).toBeHidden();
  await expect(page.locator("#app")).toBeVisible({ timeout: 12000 });
  await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
  expect(await page.evaluate(() => window.__loginShown)).toBe(false);
});

test("a missing login still shows authentication without Get Token", async ({ page, context }, info) => {
  await login(page);
  await context.clearCookies();
  await page.reload();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#auth-restore")).toBeHidden();
  await expect(page.locator("#token")).toBeEnabled();
  await expect(page.locator("#token-help, .auth-help")).toHaveCount(0);
  await expect(page.locator("#auth-screen")).not.toContainText("Get a token");
  await expect(page.locator("#app")).toBeHidden();
  expect(await page.evaluate(() => sessionStorage.getItem("abr.page-state.v1"))).toBeNull();
  await page.screenshot({ path: info.outputPath("sign-in-without-help.png"), animations: "disabled" });
});
