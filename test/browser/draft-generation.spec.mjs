import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";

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
  if (!await card.isVisible()) await page.locator("#sessions-tab").click();
  await card.click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) test(`live rebind preserves text, caret and Queue without legacy banners at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.locator("#message").fill("Keep this draft through extension reload");
  await page.locator("#input-mode").click();
  await page.locator("#message").focus();
  await page.locator("#message").evaluate(element => element.setSelectionRange(5, 9));
  await control(request, "session", { id: PAYMENTS, patch: { generation: "new-binding" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "new-binding");
  await expect(page.locator("#message")).toHaveValue("Keep this draft through extension reload");
  expect(await page.locator("#message").evaluate(element => [element.selectionStart, element.selectionEnd])).toEqual([5, 9]);
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await expect(page.locator("#generation-notice,#confirm-generation")).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("restored-draft.png"), animations: "disabled" });
  await page.locator("#message").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0]).toMatchObject({
    sessionId: PAYMENTS, generation: "new-binding", text: "Keep this draft through extension reload", mode: "enqueue",
  });
});

test("an inactive session recovers its draft after its binding changes", async ({ page, request }) => {
  await login(page);
  await page.locator("#message").fill("Payments draft");
  await select(page, DOCS);
  await page.locator("#message").fill("Docs draft");
  await control(request, "session", { id: PAYMENTS, patch: { generation: "new-binding" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "new-binding");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", "draft");
  await select(page, PAYMENTS);
  await expect(page.locator("#message")).toHaveValue("Payments draft");
  await select(page, DOCS);
  await expect(page.locator("#message")).toHaveValue("Docs draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("a submitted prompt is not restored or resent when a generation changes", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  await page.locator("#message").fill("Already submitted once");
  await page.locator("#message").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  await control(request, "session", { id: PAYMENTS, patch: { generation: "new-binding" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "new-binding");
  await expect(page.locator("#message")).toHaveValue("");
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("");
  const commands = (await control(request, "commands")).commands;
  expect(commands).toHaveLength(1);
  expect(commands[0].generation).toBe("generation-1");
});

test("a stale send refreshes the binding and restores its rejected draft without resubmitting", async ({ page, request }) => {
  await login(page);
  await page.route("**/api/commands", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await control(request, "session", { id: PAYMENTS, patch: { generation: "new-binding" } });
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Stale generation" }) });
  });
  await page.locator("#message").fill("Rejected, not sent");
  await page.locator("#message").press("Enter");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "new-binding");
  await expect(page.locator("#message")).toHaveValue("Rejected, not sent");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390]) test(`history shutdown leaves cached reading geometry intact at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const before = await page.locator("#conversation-view").boundingBox();
  await control(request, "native-history", { unavailable: true, reason: "Server is shutting down" });
  await expect(page.locator("#history-status-retry")).toBeVisible();
  await expect(page.locator("#history-state")).toBeHidden();
  await expect(page.locator("#app")).not.toContainText("Server is shutting down");
  await expect(page.locator("#app")).not.toContainText("Showing only messages already loaded");
  await expect(page.locator("#events")).toContainText("Retry strategy");
  expect(await page.locator("#conversation-view").boundingBox()).toEqual(before);
  await page.screenshot({ path: info.outputPath("cached-history-clean.png"), animations: "disabled" });
  await control(request, "native-history", { unavailable: false, notify: false });
  await page.locator("#history-status-retry").click();
  await expect(page.locator("#history-status-retry")).toBeHidden();
});
