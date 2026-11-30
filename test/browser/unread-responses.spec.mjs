import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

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
  if (!await target.isVisible() || await target.evaluate(element => Boolean(element.closest("[inert]")))) {
    await page.locator("#sessions-tab").click();
  }
  await target.click();
}
async function complete(request, id) {
  await control(request, "session", { id: DOCS, patch: { activity: "idle", lastResponse: { id, completed: true } } });
}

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
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.manualUnread)).toContain(DOCS);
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
  if (width < 600) await page.locator("#sessions-tab").click();
  await expect(dot).toBeVisible();
  await expect(dot).toHaveAccessibleName("Completed (unread)");
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  await page.screenshot({ path: info.outputPath("completed-unread.png"), animations: "disabled" });

  await select(page, DOCS);
  await expect(dot).toHaveAttribute("data-state", "idle");
  await expect(page.getByRole("status", { name: "Session status", exact: true })).toHaveText("Idle");
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.readResponses)).toContainEqual([DOCS, "reply-1"]);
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

  await page.locator("#machines-tab").click();
  await complete(request, "reply-4");
  await expect(dot).toHaveAttribute("data-state", "unread");
  await page.reload();
  await expect(page.locator("#machines-page")).toBeVisible();
  await expect(dot).toHaveAttribute("data-state", "unread");
  await page.locator("#sessions-tab").click();
  await expect(dot).toHaveAttribute("data-state", "idle");
});
