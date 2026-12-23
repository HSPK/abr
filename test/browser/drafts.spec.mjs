import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openSidebar, openWorkspaceControls } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function select(page, id) {
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${id}"]`).click();
}

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await expect(page.locator("#app")).toBeVisible();
  await select(page, PAYMENTS);
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
}

test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390, 320]) {
  test.describe(`draft visibility at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("draft markers survive switches without exposing text or treating mode-only changes as drafts", async ({ page, request }, info) => {
      await login(page);
      await page.locator("#input-mode").click();
      await expect(page.locator('.session-indicator[data-state="draft"]')).toHaveCount(0);
      const payText = "Unsent Payments-only text.";
      const docsText = "Unsent Documentation-only text.";
      await page.locator("#message").fill(payText);
      await select(page, DOCS);
      await page.locator("#message").fill(docsText);
      await select(page, PAYMENTS);
      await expect(page.locator("#message")).toHaveValue(payText);
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      await openSidebar(page);
      await expect(page.locator('.session-indicator[data-state="draft"]:visible')).toHaveCount(2);
      await expect(page.locator("#session-list")).not.toContainText(payText);
      await expect(page.locator("#session-list")).not.toContainText(docsText);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("drafts-light.png") });
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await openSidebar(page);
      await page.screenshot({ path: info.outputPath("drafts-dark.png") });
      await select(page, DOCS);
      await expect(page.locator("#message")).toHaveValue(docsText);
      await page.locator("#message").fill("");
      await expect(page.locator(`.session-card[data-session-id="${DOCS}"] .session-indicator`)).not.toHaveAttribute("data-state", "draft");
      await select(page, PAYMENTS);
      await expect(page.locator("#message")).toHaveValue(payText);
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });
  });
}

test("typing within a nonempty draft updates no session-card content", async ({ page }) => {
  await login(page);
  await page.locator("#message").fill("Initial draft");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", "draft");
  await page.evaluate(() => {
    window.draftCardChanges = 0;
    window.draftCardObserver = new MutationObserver((records) => { window.draftCardChanges += records.length; });
    window.draftCardObserver.observe(document.querySelector("#session-list"), { childList: true, subtree: true });
  });
  await page.locator("#message").fill("A longer version of the same unsent draft.");
  expect(await page.evaluate(() => { window.draftCardObserver.disconnect(); return window.draftCardChanges; })).toBe(0);
  await page.locator("#message").fill("");
  await expect(page.locator('.session-indicator[data-state="draft"]')).toHaveCount(0);
});

test("a delayed delivery leaves the phone composer focused and usable after Send", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await login(page);
  await page.route("**/api/commands", route => route.abort("connectionfailed"));
  const input = page.locator("#message");
  await input.fill("First draft");
  await page.locator("#send").click();
  const status = page.locator(".local-message-error");
  await expect(status).toHaveText("Confirming delivery");
  await expect(page.locator("#toast")).toBeHidden();
  await expect(input).toBeFocused();
  await page.keyboard.insertText("Next draft");
  await expect(input).toHaveValue("Next draft");
  const bounds = await status.boundingBox();
  expect(bounds.y + bounds.height).toBeLessThanOrEqual((await page.locator("#message-form").boundingBox()).y);
  await page.locator("#input-mode").click();
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("draft markers stay with their own sessions across active and inactive rebinds", async ({ page, request }, info) => {
  await login(page);
  await page.locator("#message").fill("Old Payments generation draft.");
  await select(page, DOCS);
  await page.locator("#message").fill("Old Documentation generation draft.");
  await select(page, PAYMENTS);
  await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
  const paymentMarker = page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`);
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "generation-2");
  await expect(paymentMarker).toHaveAttribute("data-state", "draft");
  await expect(paymentMarker).toHaveAttribute("aria-label", "Draft");
  await expect(page.locator("#message")).toHaveValue("Old Payments generation draft.");
  await control(request, "session", { id: DOCS, patch: { generation: "generation-2" } });
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"]`)).toHaveAttribute("data-generation", "generation-2");
  await expect(page.locator('.session-indicator[data-state="draft"]')).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("rebound-drafts.png") });
  await select(page, DOCS);
  await expect(page.locator("#message")).toHaveValue("Old Documentation generation draft.");
  await page.locator("#message").fill("");
  await expect(page.locator('.session-indicator[data-state="draft"]')).toHaveCount(1);
  await expect(paymentMarker).toHaveAttribute("data-state", "draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("submission receipts clear draft markers and definitive rejection restores them without retry", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  const text = "A synthetic instruction that will be rejected.";
  const marker = page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`);
  await page.locator("#message").fill(text);
  await expect(marker).toHaveAttribute("data-state", "draft");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
  await expect(page.locator("#message")).toBeFocused();
  await expect(marker).toHaveAttribute("data-state", "working");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const command = (await control(request, "commands")).commands[0];
  await control(request, "command-result", { commandId: command.id, status: "rejected", error: "Fixture rejection" });
  await expect(page.locator("#message")).toHaveValue(text);
  await expect(marker).toHaveAttribute("data-state", "draft");
  expect((await control(request, "commands")).commands).toHaveLength(1);
  await openWorkspaceControls(page);
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator(".session-indicator")).toHaveCount(0);
});
