import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await page.locator("#message").fill("Keep this draft during refresh.");
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) {
  test.describe(`manual refresh at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width <= 820, hasTouch: width <= 820 });
    for (const surface of ["sessions", "machines"]) {
      test(`${surface} shows shared pending state and clears it after the inventory arrives`, async ({ page }, info) => {
        await login(page);
        if (surface === "machines") await page.locator("#machines-tab").click();
        else if (width <= 820) await page.locator("#sidebar-toggle").click();
        let release, calls = 0;
        const held = new Promise(resolve => { release = resolve; });
        await page.route("**/api/sessions", async route => {
          calls++;
          const response = await route.fetch();
          await held;
          await route.fulfill({ response });
        });
        try {
          const button = page.locator(surface === "sessions" ? "#refresh" : "#machine-refresh");
          await button.click();
          await expect.poll(() => calls).toBe(1);
          await expect(button).toHaveAttribute("aria-label", `Refreshing ${surface}`);
          for (const selector of ["#refresh", "#machine-refresh"]) {
            await expect(page.locator(selector)).toHaveAttribute("aria-busy", "true");
            await expect(page.locator(selector)).toBeDisabled();
          }
          await page.screenshot({ path: info.outputPath("pending-refresh.png"), fullPage: true });
          release();
          await expect(button).toHaveAttribute("aria-busy", "false");
          await expect(button).toBeEnabled();
          expect(calls).toBe(1);
          await expect(page.locator("#message")).toHaveValue("Keep this draft during refresh.");
        } finally { release(); }
      });
    }
  });
}

test("server inventory invalidations during a manual refresh are not suppressed", async ({ page, request }) => {
  await login(page);
  let release, calls = 0;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions", async route => {
    calls++;
    const response = await route.fetch();
    if (calls === 1) await held;
    await route.fulfill({ response });
  });
  try {
    await page.locator("#refresh").click();
    await expect.poll(() => calls).toBe(1);
    await control(request, "session", { id: PAYMENTS, patch: { title: "Changed during refresh" } });
    release();
    await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .card-title`)).toHaveText("Changed during refresh");
    expect(calls).toBeGreaterThanOrEqual(2);
    await expect(page.locator("#refresh")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("#message")).toHaveValue("Keep this draft during refresh.");
  } finally { release(); }
});

test("a refresh queued behind history work stays pending until its own inventory request finishes", async ({ page, request }) => {
  await login(page);
  let historyRelease, inventoryRelease, historyCalls = 0, inventoryCalls = 0;
  const historyHeld = new Promise(resolve => { historyRelease = resolve; });
  const inventoryHeld = new Promise(resolve => { inventoryRelease = resolve; });
  await page.route("**/sync?**", async route => {
    historyCalls++;
    const response = await route.fetch();
    await historyHeld;
    await route.fulfill({ response });
  });
  await page.route("**/api/sessions", async route => {
    inventoryCalls++;
    const response = await route.fetch();
    await inventoryHeld;
    await route.fulfill({ response });
  });
  try {
    await control(request, "events", { prefix: "New native event" });
    await expect.poll(() => historyCalls).toBeGreaterThan(0);
    await page.locator("#refresh").click();
    await expect(page.locator("#refresh")).toHaveAttribute("aria-label", "Refresh queued");
    expect(inventoryCalls).toBe(0);
    historyRelease();
    await expect.poll(() => inventoryCalls).toBe(1);
    await expect(page.locator("#refresh")).toHaveAttribute("aria-label", "Refreshing sessions");
    inventoryRelease();
    await expect(page.locator("#refresh")).toHaveAttribute("aria-busy", "false");
  } finally { historyRelease(); inventoryRelease(); }
});

test("failed inventory reads release manual state and reduced-motion keeps nonanimated feedback", async ({ page }) => {
  await login(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions", async route => {
    await held;
    await route.fulfill({ status: 503, json: { error: "Synthetic inventory failure" } });
  });
  try {
    await page.locator("#refresh").click();
    await expect(page.locator("#refresh")).toHaveAttribute("aria-busy", "true");
    await expect(page.locator("#refresh svg")).toHaveCSS("animation-name", "none");
    release();
    await expect(page.locator("#connection-notice")).toBeVisible();
    await expect(page.locator("#refresh")).toBeEnabled();
    await expect(page.locator("#refresh")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("#message")).toHaveValue("Keep this draft during refresh.");
  } finally { release(); await page.unroute("**/api/sessions"); }
});

test("expired authentication clears pending refresh without leaving a stale spinner", async ({ page }) => {
  await login(page);
  await page.route("**/api/sessions", route => route.fulfill({ status: 401, json: { error: "Synthetic expiry" } }));
  await page.locator("#refresh").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#refresh")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator("#refresh")).toBeDisabled();
});
