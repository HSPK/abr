import { test, expect } from "@playwright/test";
import { expandSessionProjects, serverReadMarker } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { openMachine, openSidebar } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
}
const card = (page, id) => page.locator(`.session-card[data-session-id="${id}"]`);
async function select(page, id) {
  const target = card(page, id);
  await target.waitFor({ state: "attached" });
  await openSidebar(page);
  await target.click();
}
async function complete(request, id) {
  await control(request, "session", { id: DOCS, patch: { activity: "idle", lastResponse: { id, completed: true } } });
}

test("independent signed-in browsers share read and manual unread changes live", async ({ browser, page, request }) => {
  await control(request, "reset");
  await complete(request, "shared-reply");
  const other = await browser.newContext();
  try {
    const mobile = await other.newPage();
    await mobile.setViewportSize({ width: 390, height: 900 });
    for (const client of [page, mobile]) {
      await client.goto("/");
      await client.locator("#token").fill(TEST_TOKEN);
      await client.locator("#connect").click();
      await expandSessionProjects(client);
      await expect(card(client, DOCS).locator(".session-indicator")).toHaveAttribute("data-state", "unread");
    }
    const mobileDot = card(mobile, DOCS).locator(".session-indicator");
    await select(page, DOCS);
    await expect(mobileDot).toHaveAttribute("data-state", "idle");
    await card(mobile, DOCS).click({ button: "right" });
    await mobile.getByRole("menuitem", { name: "Mark as unread", exact: true }).click();
    await expect(card(page, DOCS).locator(".session-indicator")).toHaveAttribute("data-state", "unread");
    await page.reload();
    await expect(card(page, DOCS).locator(".session-indicator")).toHaveAttribute("data-state", "unread");
    await select(page, DOCS);
    await expect(mobileDot).toHaveAttribute("data-state", "idle");
  } finally { await other.close(); }
});

test("a failed read update silently restores the server indicator and allows an explicit retry", async ({ page, request }) => {
  await control(request, "reset");
  await complete(request, "retry-reply");
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.route("**/api/session-read-marker", route => route.fulfill({ status: 503, json: { code: "storage_unavailable" } }));
  const failed = page.waitForResponse("**/api/session-read-marker");
  await select(page, DOCS);
  expect((await failed).status()).toBe(503);
  const dot = card(page, DOCS).locator(".session-indicator");
  await expect(dot).toHaveAttribute("data-state", "unread");
  await expect(page.locator("#toast")).toBeHidden();
  expect(await serverReadMarker(page, DOCS)).toBeUndefined();
  await page.unroute("**/api/session-read-marker");
  await select(page, DOCS);
  await expect.poll(() => serverReadMarker(page, DOCS)).toMatchObject({ responseId: "retry-reply", manualUnread: false });
  await expect(dot).toHaveAttribute("data-state", "idle");
});

test("manual unread survives sync and refresh without selecting the session or losing drafts", async ({ page, request }) => {
  await control(request, "reset");
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await select(page, DOCS);
  await page.locator("#message").fill("Keep this draft");
  await card(page, DOCS).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Mark as unread", exact: true }).click();
  const dot = card(page, DOCS).locator(".session-indicator");
  await expect(dot).toHaveAttribute("data-state", "unread");
  await complete(request, "manual-new-reply");
  await expect(dot).toHaveAttribute("data-state", "unread");
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  await expect.poll(() => serverReadMarker(page, DOCS)).toMatchObject({ manualUnread: true });
  await page.reload();
  await expect(dot).toHaveAttribute("data-state", "unread");
  await card(page, DOCS).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Mark as read", exact: true }).click();
  await expect(dot).toHaveAttribute("data-state", "draft");
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  await page.locator("#message").fill("");
  await expect(dot).toHaveAttribute("data-state", "idle");
  await select(page, PAYMENTS);
  await complete(request, "next-reply");
  await expect(dot).toHaveAttribute("data-state", "unread");
});

for (const width of [1440, 390]) test(`completed unread replies are orange until opened and survive refresh at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset");
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await expect(card(page, PAYMENTS)).toBeVisible();
  await card(page, PAYMENTS).click();
  const dot = card(page, DOCS).locator(".session-indicator");
  await expect(dot).toHaveAttribute("data-state", "idle");
  await control(request, "session", { id: DOCS, patch: { activity: "running", lastResponse: { id: "reply-1", completed: false } } });
  await expect(dot).toHaveAttribute("data-state", "working");
  await complete(request, "reply-1");
  await expect(dot).toHaveAttribute("data-state", "unread");
  await expect(dot).toHaveAttribute("aria-label", "Completed (unread)");
  await page.reload();
  await expect(dot).toHaveAttribute("data-state", "unread");
  await openSidebar(page);
  await expect(dot).toBeVisible();
  await expect(dot).toHaveAccessibleName("Completed (unread)");
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  await page.screenshot({ path: info.outputPath("completed-unread.png"), animations: "disabled" });

  await select(page, DOCS);
  await expect(dot).toHaveAttribute("data-state", "idle");
  await expect(page.getByRole("status", { name: "Session status", exact: true })).toHaveText("Idle");
  await expect.poll(() => serverReadMarker(page, DOCS)).toMatchObject({ responseId: "reply-1", manualUnread: false });
  await page.reload();
  await expect(dot).toHaveAttribute("data-state", "idle");
  await select(page, PAYMENTS);
  await control(request, "session", { id: DOCS, patch: { generation: "reconnected", activity: "unknown" } });
  await expect(dot).toHaveAttribute("data-state", "idle");
  await complete(request, "reply-2");
  await expect(dot).toHaveAttribute("data-state", "unread");
  await select(page, DOCS);
  await expect(dot).toHaveAttribute("data-state", "idle");
  await complete(request, "reply-3");
  await expect(dot).toHaveAttribute("data-state", "idle");

  await openMachine(page, MACHINE);
  await expect(page.locator("#machines-page")).toBeVisible();
  await complete(request, "reply-4");
  await expect(dot).toHaveAttribute("data-state", "unread");
  await page.reload();
  await expect(page.locator("#machines-page")).toBeVisible();
  await expect(dot).toHaveAttribute("data-state", "unread");
  await select(page, DOCS);
  await expect(dot).toHaveAttribute("data-state", "idle");
});
