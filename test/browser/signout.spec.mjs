import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openUserIndex, refreshWorkspace } from "./panels.mjs";

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft until logout is confirmed.");
}
async function signout(page) {
  if (!await page.locator("#disconnect").isVisible()) await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect(response.ok()).toBe(true);
});

for (const width of [1440, 390]) {
  test.describe(`sign-out feedback at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width <= 820, hasTouch: width <= 820 });
    for (const workspace of ["sessions", "machines"]) {
      test(`unconfirmed sign-out remains visible on ${workspace} and retries only on request`, async ({ page, request }, info) => {
        await login(page);
        let calls = 0, release;
        const held = new Promise(resolve => { release = resolve; });
        await page.route("**/api/auth/logout", async route => {
          calls++;
          if (calls === 1) {
            await route.fulfill({ status: 503, json: { error: "Synthetic sign-out failure" } });
            return;
          }
          await held;
          await route.continue();
        });
        try {
          await page.locator(`#${workspace}-tab`).click();
          await signout(page);
          const notice = page.locator("#signout-notice");
          await expect(notice).toBeVisible();
          await expect(notice).toContainText("may still be signed in");
          await expect(page.locator("#auth-screen")).toBeHidden();
          await expect(page.locator("#message")).toHaveValue("Keep this draft until logout is confirmed.");
          expect((await page.request.get("/api/sessions")).status()).toBe(200);
          await request.post(`${CONTROL_URL}/session`, {
            headers: { authorization: `Bearer ${TEST_TOKEN}` },
            data: { id: PAYMENTS, patch: { title: "Updated Payments metadata" } },
          });
          await expect(page.locator(".session-card[data-session-id='" + PAYMENTS + "'] .card-title")).toHaveText("Updated Payments metadata");
          await expect(notice).toBeVisible();
          expect(calls).toBe(1);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          await page.screenshot({ path: info.outputPath("unconfirmed-signout.png"), fullPage: true });
          await page.locator("#signout-retry").click();
          await expect(page.locator("#signout-retry")).toBeDisabled();
          await expect(page.locator("#disconnect")).toBeDisabled();
          await expect(page.locator("#signout-retry")).toHaveText("Signing out\u2026");
          await expect(page.locator("#message")).toHaveValue("Keep this draft until logout is confirmed.");
          expect(calls).toBe(2);
          release();
          await expect(page.locator("#auth-screen")).toBeVisible();
          await expect(notice).toBeHidden();
          await expect(page.locator("#message")).toHaveValue("");
        } finally { release(); }
      });
    }
  });
}

test("reconnecting stays in the dot while a failed sign-out remains explicit", async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await login(page);
  await page.route("**/api/sessions", route => route.abort("failed"));
  await page.locator("#workspace-menu-toggle").click();
  await refreshWorkspace(page);
  await expect(page.locator("#connection-status")).toHaveClass(/reconnecting/);
  await page.locator("#machines-tab").click();
  await page.route("**/api/auth/logout", route => route.abort("failed"));
  await signout(page);
  await expect(page.locator("#signout-notice")).toBeVisible();
  await expect(page.locator("#connection-notice")).toHaveCount(0);
  await expect(page.locator("#signout-retry")).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("stacked-account-connection-warnings.png"), fullPage: true });
  await page.unroute("**/api/sessions");
});

test("late failed logout cannot restore a warning after another tab revokes the session", async ({ page, context }) => {
  await login(page);
  let release, entered;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  await page.route("**/api/auth/logout", async route => {
    entered();
    await held;
    await route.fulfill({ status: 503, json: { error: "Late synthetic failure" } });
  });
  try {
    await page.locator("#machines-tab").click();
    await signout(page);
    await started;
    await expect(page.locator("#disconnect")).toHaveText("Signing out\u2026");
    const other = await context.newPage();
    await other.goto("/");
    await expect(other.locator("#app")).toBeVisible();
    await signout(other);
    await expect(page.locator("#auth-screen")).toBeVisible();
    release();
    await expect(page.locator("#signout-notice")).toBeHidden();
    await expect(page.locator("#disconnect")).toHaveText("Sign in");
  } finally { release(); }
});

for (const width of [1440, 390, 320]) {
  test(`an unresolved sign-out notice does not intercept opened navigation at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await login(page);
    let requests = 0;
    await page.route("**/api/auth/logout", route => {
      requests++;
      return route.fulfill({ status: 503, json: { error: "Synthetic failure" } });
    });
    await signout(page);
    await expect(page.locator("#signout-notice")).toBeVisible();
    if (width > 820) {
      await page.locator("#workspace-menu-toggle").click();
      await page.locator("#connection-origin").click();
      await page.screenshot({ path: info.outputPath("menu-above-notice.png"), fullPage: true });
      await page.keyboard.press("Escape");
    } else {
      await page.locator("#sessions-tab").click();
      await page.locator("#filter-toggle").click();
      await page.locator('[data-status="working"]').click();
      await expect(page.locator('[data-status="working"]')).toHaveAttribute("aria-pressed", "true");
      await page.screenshot({ path: info.outputPath("filters-above-notice.png"), fullPage: true });
      await page.keyboard.press("Escape");
      await page.locator("#sessions-tab").click();
      await openUserIndex(page);
      await page.locator("#user-index-close").click();
      await expect(page.locator("#user-message-rail")).not.toHaveClass(/is-open/);
    }
    await expect(page.locator("#signout-notice")).toBeVisible();
    await expect(page.locator("#message")).toHaveValue("Keep this draft until logout is confirmed.");
    expect(requests).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
