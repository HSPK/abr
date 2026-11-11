import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) test(`header indicates initial and live message synchronization at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  let releaseInitial, initialEntered = false, releaseSync, syncEntered = false;
  const initial = new Promise(resolve => { releaseInitial = resolve; }), sync = new Promise(resolve => { releaseSync = resolve; });
  await page.route("**/api/sessions/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes("payments") && url.pathname.endsWith("/bootstrap")) {
      initialEntered = true; await initial;
    }
    if (url.pathname.includes("payments") && url.pathname.endsWith("/sync") && syncEntered) await sync;
    await route.continue();
  });
  try {
    await login(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect.poll(() => initialEntered).toBe(true);
    const indicator = page.locator(".conversation-heading #history-syncing");
    await expect(indicator).toBeVisible();
    await expect(indicator).toHaveAttribute("aria-label", "Syncing messages");
    expect(await indicator.evaluate(element => getComputedStyle(element, "::before").animationName)).toBe("running-orbit");
    await page.screenshot({ path: info.outputPath("initial-sync.png"), animations: "disabled" });
    releaseInitial();
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await expect(indicator).toBeHidden();
    await expect(page.getByRole("status", { name: "Session status", exact: true })).toHaveText("Working");
    await page.locator("#message").fill("Preserved during synchronization");
    const before = await page.locator(".history-panel").boundingBox();
    syncEntered = true;
    await control(request, "events", { id: PAYMENTS, prefix: "Fresh sync result", count: 1 });
    await expect(indicator).toBeVisible();
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await expect(page.locator("#message")).toHaveValue("Preserved during synchronization");
    expect(await page.locator(".history-panel").boundingBox()).toEqual(before);
    await page.locator("#machines-tab").click();
    await expect(indicator).toBeHidden();
    await page.locator("#sessions-tab").click();
    if (width < 820) await page.locator("#sessions-tab").click();
    await expect(indicator).toBeVisible();
    await expect(page.locator("#app")).not.toHaveClass(/sidebar-collapsed/);
    await page.screenshot({ path: info.outputPath("live-sync.png"), animations: "disabled" });
    releaseSync();
    await expect(page.locator("#events")).toContainText("Fresh sync result");
    await expect(indicator).toBeHidden();
  } finally { releaseInitial(); releaseSync(); }
});

test("a previous session's response cannot clear the new session's sync indicator", async ({ page, request }) => {
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-syncing")).toBeHidden();
  let releaseOld, releaseNew, oldEntered = false, newEntered = false, oldReleased = false;
  const old = new Promise(resolve => { releaseOld = resolve; }), next = new Promise(resolve => { releaseNew = resolve; });
  await page.route("**/api/sessions/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes("payments") && path.endsWith("/sync")) {
      oldEntered = true; await old; await route.continue(); oldReleased = true; return;
    }
    if (path.includes("docs") && path.endsWith("/bootstrap")) { newEntered = true; await next; }
    await route.continue();
  });
  try {
    await control(request, "events", { prefix: "Old session update" });
    await expect.poll(() => oldEntered).toBe(true);
    await expect(page.locator("#history-syncing")).toBeVisible();
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await expect.poll(() => newEntered).toBe(true);
    releaseOld(); await expect.poll(() => oldReleased).toBe(true);
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
    await expect(page.locator("#history-syncing")).toBeVisible();
    releaseNew();
    await expect(page.locator("#events")).toContainText("Documentation build is complete");
    await expect(page.locator("#history-syncing")).toBeHidden();
  } finally { releaseOld(); releaseNew(); }
});

test("a failed message read ends its sync indicator rather than leaving a permanent spinner", async ({ page, request }) => {
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-syncing")).toBeHidden();
  let release, entered = false, failed = false;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/sync?*", async route => {
    if (!route.request().url().includes("payments") || failed) return route.continue();
    entered = true; await pending; failed = true;
    await route.fulfill({ status: 503, json: { error: "Synthetic read failure" } });
  });
  try {
    await control(request, "events", { prefix: "Read failure" });
    await expect.poll(() => entered).toBe(true);
    await expect(page.locator("#history-syncing")).toBeVisible();
    release();
    await expect(page.locator("#history-syncing")).toBeHidden();
    await expect(page.locator("#events")).toContainText("Retry strategy");
  } finally { release(); }
});
