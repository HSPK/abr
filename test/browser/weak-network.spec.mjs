import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data,
  });
  expect(response.ok()).toBe(true);
  return response.json();
}

test("server negotiates Brotli and conditional /api/sessions versions", async ({ request }) => {
  await control(request, "reset");
  const asset = await request.get("/assets/app.js", {
    headers: { "accept-encoding": "br, gzip" },
  });
  expect(asset.ok()).toBe(true);
  expect(asset.headers()["content-encoding"]).toBe("br");

  const first = await request.get("/api/sessions", {
    headers: { authorization: `Bearer ${TEST_TOKEN}`, "accept-encoding": "br, gzip" },
  });
  expect(first.ok()).toBe(true);
  const firstBody = await first.json();
  expect(typeof firstBody.version).toBe("string");
  expect(firstBody.version.length).toBeGreaterThan(0);

  const unchanged = await request.get(`/api/sessions?version=${encodeURIComponent(firstBody.version)}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
  });
  expect(unchanged.ok()).toBe(true);
  expect(await unchanged.json()).toEqual({ unchanged: true, version: firstBody.version });
});

test("offline/online transitions show non-shifting network chip and recover cleanly", async ({ page, context, request }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await control(request, "reset");
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");

  const chip = page.locator(".network-status-chip");
  await expect(chip).toBeHidden();
  const headingBefore = await page.locator(".conversation-heading").boundingBox();
  expect(headingBefore).not.toBeNull();

  await context.setOffline(true);
  try {
    await expect(chip).toBeVisible();
    await expect(page.locator("#network-reconnect")).toBeVisible();
    const headingOffline = await page.locator(".conversation-heading").boundingBox();
    expect(headingOffline).not.toBeNull();
    expect(Math.abs(headingOffline.y - headingBefore.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(headingOffline.height - headingBefore.height)).toBeLessThanOrEqual(1);
  } finally {
    await context.setOffline(false);
  }

  await expect(chip).toBeHidden({ timeout: 10000 });
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);

  // Also verify manual Reconnect click recovers from a stalled/failed API sync.
  let blockSync = true;
  await page.route("**/api/sessions*", (route) => blockSync ? route.abort("failed") : route.continue());
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(chip).toBeVisible();
  blockSync = false;
  await page.locator("#network-reconnect").click();
  await expect(chip).toBeHidden({ timeout: 10000 });
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
});

test("degraded connection status hover title shows single-word reason and ignores 3g with healthy latency", async ({ page, request }) => {
  await control(request, "reset");
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { effectiveType: "3g", rtt: 120, saveData: false },
    });
  });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  const status = page.locator("#connection-status");
  await expect(status).toHaveClass(/connected/);
  await expect(status).not.toHaveClass(/degraded/);
  await expect(status).toBeHidden();

  await page.addInitScript(() => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { effectiveType: "2g", rtt: 120, saveData: false },
    });
  });
  await page.reload();
  await expect(status).toBeVisible();
  await expect(status).toHaveClass(/degraded/);
  await expect(status).toHaveAttribute("title", "2g");
  await expect(status).toHaveAttribute("aria-label", "2g");
});
