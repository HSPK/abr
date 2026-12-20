import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await expect(page.locator("#events")).toContainText("Retry strategy");
}

const sidebarWidth = (page) => page.locator("#session-panel").evaluate((element) => element.getBoundingClientRect().width);

test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("incomplete slash input has suggestions but no redundant hint or footer message", async ({ page, request }) => {
  await login(page);
  await expect(page.locator("#composer-feedback")).toBeHidden();
  await page.locator("#message").fill("/");
  await expect(page.locator("#slash-suggestions")).toBeVisible();
  await expect(page.locator("#input-help")).toBeHidden();
  await expect(page.locator("#composer-feedback")).toBeHidden();
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await page.locator("#message").press("Control+Enter");
  await page.locator("#message").fill("/comp");
  await expect(page.getByRole("option", { name: /\/compact/ })).toBeVisible();
  await expect(page.locator("#input-help")).toBeHidden();
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await expect(page.locator("#message-form .field-help, #message-form .notice, #composer-help, #slash-empty")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Choose a slash command.");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#message").fill("An ordinary draft");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("An ordinary draft");
  await expect(page.locator("#composer-feedback")).toBeHidden();
});

test("only necessary input feedback occupies space above the composer", async ({ page }, info) => {
  await login(page);
  await page.locator("#message").fill("/unsupported");
  await expect(page.locator("#composer-feedback")).toBeVisible();
  await expect(page.locator("#input-help")).toContainText("not available remotely");
  await expect(page.locator("#slash-suggestions")).toBeHidden();
  const feedbackAboveInput = () => page.evaluate(() => {
    const panel = document.querySelector("#composer-feedback").getBoundingClientRect();
    const composer = document.querySelector("#message-form").getBoundingClientRect();
    return panel.bottom <= composer.top && panel.height <= 240;
  });
  expect(await feedbackAboveInput()).toBe(true);
  await page.screenshot({ path: info.outputPath("input-feedback-above.png") });
  await page.locator("#message").fill("Deliver this input.");
  await expect(page.locator("#composer-feedback")).toBeHidden();
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
  await expect(page.locator("#composer-feedback")).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#message").fill("!native command");
  await expect(page.locator("#input-help")).toContainText("local Copilot terminal");
  expect(await feedbackAboveInput()).toBe(true);
});

test("sidebar drag resizing keeps the pane divider aligned and preserves the selected draft", async ({ page, request }, info) => {
  await login(page);
  await page.locator("#message").fill("Keep this exact draft");
  const grip = page.getByRole("separator", { name: "Resize sidebar" });
  const box = await grip.boundingBox();
  const initial = await sidebarWidth(page);
  await page.mouse.move(box.x + box.width / 2, box.y + 100);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + 100, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => sidebarWidth(page)).toBe(initial + 120);
  await expect(grip).toHaveAttribute("aria-valuenow", String(initial + 120));
  expect(await page.evaluate(() => document.querySelector("#workspace").getBoundingClientRect().left - document.querySelector("#session-panel").getBoundingClientRect().right)).toBe(0);
  await expect(page.locator("#message")).toHaveValue("Keep this exact draft");
  await expect(page.locator(".session-card[aria-pressed=true] .card-title")).toHaveText("Payments API");
  await page.screenshot({ path: info.outputPath("resized-sidebar.png") });
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  expect(await sidebarWidth(page)).toBe(initial + 120);
  await expect(page.locator("#message")).toHaveValue("Keep this exact draft");
  await grip.dblclick();
  await expect.poll(() => sidebarWidth(page)).toBe(initial);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("sidebar keyboard bounds, drag cancellation and narrow screens never overflow", async ({ page }) => {
  await login(page);
  const grip = page.getByRole("separator", { name: "Resize sidebar" });
  await grip.focus();
  await grip.press("End");
  await expect.poll(() => sidebarWidth(page)).toBe(480);
  await grip.press("ArrowLeft");
  await expect.poll(() => sidebarWidth(page)).toBe(470);
  await grip.press("Home");
  await expect.poll(() => sidebarWidth(page)).toBe(220);
  const box = await grip.boundingBox();
  await page.mouse.move(box.x + 6, box.y + 100);
  await page.mouse.down();
  await page.mouse.move(box.x + 86, box.y + 100, { steps: 4 });
  await expect.poll(() => sidebarWidth(page)).toBe(300);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(() => sidebarWidth(page)).toBe(220);
  await expect(page.locator("html")).not.toHaveClass(/pane-resizing/);
  await grip.press("End");
  await page.setViewportSize({ width: 900, height: 800 });
  await expect.poll(() => page.locator("#workspace").evaluate(element => element.clientWidth)).toBe(480);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect.poll(() => sidebarWidth(page)).toBe(480);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#conversation-nav-toggle").click();
  await grip.focus();
  await grip.press("Home");
  await expect.poll(() => sidebarWidth(page)).toBe(200);
  const magnifier = page.locator("#navigation-rail .icon-search");
  await expect(magnifier).toBeVisible();
  await expect(page.locator("#session-add")).toBeInViewport();
  await grip.press("End");
  await expect.poll(() => sidebarWidth(page)).toBe(390);
  await expect(magnifier).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
