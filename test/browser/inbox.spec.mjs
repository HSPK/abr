import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { CONTROL_URL, DOCS, expandSessionProjects, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

const headers = { authorization: `Bearer ${TEST_TOKEN}` };
const button = (page, name) => page.getByRole("button", { name, exact: true });
const badge = page => page.locator("#inbox-tab .session-indicator");
const row = (page, title) => page.locator(".inbox-row").filter({ hasText: title });
const details = page => page.getByRole("region", { name: "Notification details" });
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
}
async function send(request, title, body, sessionId = DOCS) {
  const data = { id: randomUUID(), sessionId, generation: "generation-1", title, body };
  const response = await request.post("/api/notifications/agent", { headers, data });
  expect(await response.json()).toMatchObject({ queued: 0 });
}
test.beforeEach(async ({ request }) => {
  expect((await request.post(`${CONTROL_URL}/reset`, { headers, data: {} })).ok()).toBe(true);
});

test("Inbox receives agent messages without push, syncs unread and archive, and opens the exact session", async ({ page, request, browser }, info) => {
  await login(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft");
  await button(page, "Inbox").click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(page.getByText("No notifications", { exact: true })).toBeVisible();
  await request.post(`${CONTROL_URL}/session`, { headers, data: { id: PAYMENTS,
    patch: { activity: "idle", lastResponse: { id: "ordinary", completed: true } } } });
  await send(request, "Review needed", "Two checks failed.\nPlease review the logs.");
  await send(request, "Build ready", "All checks passed.", PAYMENTS);
  await expect(page.locator(".inbox-row")).toHaveCount(2);
  await expect(badge(page)).toBeVisible();
  const other = await browser.newPage();
  try {
    await login(other);
    await button(other, "Inbox").click();
    await row(page, "Review needed").click();
    await expect(details(page).getByText("Two checks failed.", { exact: false })).toBeVisible();
    await expect(row(other, "Review needed").locator(".session-indicator")).toHaveCount(0);
    await expect(page).toHaveURL(/\/inbox\/1$/);
    await page.screenshot({ path: info.outputPath("inbox.png"), fullPage: true, animations: "disabled" });
    await button(page, "Mark as unread").click();
    await expect(row(other, "Review needed").locator(".session-indicator")).toBeVisible();
    await button(page, "Archive notification").click();
    await expect(row(other, "Review needed")).toHaveCount(0);
    await button(page, "Show archived notifications").click();
    await row(page, "Review needed").click();
    await page.reload();
    await expect(details(page)).toContainText("Please review the logs.");
    await button(page, "Restore notification").click();
    await expect(row(other, "Review needed")).toBeVisible();
    await button(page, "Show inbox").click();
    await row(page, "Build ready").click();
    await expect(badge(other)).toBeHidden();
    await button(page, "Open session").click();
    await expect(page.locator("#message")).toHaveValue("Keep this draft");
    await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  } finally { await other.close(); }
});

test.describe("compact inbox", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("touch list and detail stay separate, retain the selected page and handle new arrivals", async ({ page, request }, info) => {
    for (let n = 1; n <= 41; n++) await send(request, `Build ${n}: documentation`, `Result ${n} · ${"longword".repeat(65)}`);
    await login(page);
    await openSidebar(page);
    await button(page, "Inbox").tap();
    await expect(page.locator(".inbox-row")).toHaveCount(40);
    await expect(details(page)).toBeHidden();
    await page.screenshot({ path: info.outputPath("phone-list.png"), fullPage: true, animations: "disabled" });
    await button(page, "Older notifications").tap();
    await row(page, "Build 1:").tap();
    await expect(page.locator(".inbox-list")).toBeHidden();
    await expect(details(page)).toContainText("Result 1");
    await send(request, "New result", "Ready");
    await expect(details(page)).toContainText("Result 1");
    await page.screenshot({ path: info.outputPath("phone-detail.png"), fullPage: true, animations: "disabled" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await button(page, "Back to notifications").tap();
    await expect(row(page, "Build 1:")).toBeVisible();
    await button(page, "Newer notifications").tap();
    await expect(row(page, "Build 41:")).toBeVisible();
    await button(page, "Newer notifications").tap();
    await expect(row(page, "New result")).toBeVisible();
    await row(page, "New result").tap();
    await button(page, "Open session").tap();
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  });
});
