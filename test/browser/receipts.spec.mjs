import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openWorkspaceControls } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}

async function submit(page, text) {
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
}

test.beforeEach(async ({ request }) => { await control(request, "reset", { deferCommands: true }); });

for (const width of [1440, 390, 320]) {
  test.describe(`receipt management at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("individual dismissal keeps unresolved work, drafts and server receipts intact", async ({ page, request }, info) => {
      await login(page);
      for (const text of ["Accepted fixture", "Rejected fixture", "Queued fixture", "Unknown fixture"]) await submit(page, text);
      await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(4);
      const commands = (await control(request, "commands")).commands;
      for (const [index, status] of ["accepted", "rejected", "queued", "delivery_unknown"].entries()) {
        await control(request, "command-result", { commandId: commands[index].id, status, error: status === "rejected" ? "Fixture rejection" : undefined });
      }
      await expect(page.locator(".command .badge")).toHaveText(["Unconfirmed", "Dispatching", "Rejected", "Accepted"]);
      await page.locator("#message").fill("Keep this unsent draft.");
      const accepted = page.locator(`.command[data-command-id="${commands[0].id}"]`);
      const dismiss = accepted.getByRole("button", { name: `Dismiss receipt ${commands[0].id}`, exact: true });
      await dismiss.scrollIntoViewIfNeeded();
      await expect(page.locator("#delivery-panel > summary")).toBeInViewport({ ratio: 1 });
      await expect(page.locator("#clear-deliveries")).toBeInViewport({ ratio: 1 });
      if (width <= 820) expect((await dismiss.boundingBox()).height).toBeGreaterThanOrEqual(44);
      await page.screenshot({ path: info.outputPath("mixed-receipts-light.png") });
      await dismiss.click();
      await expect(page.locator("#delivery-count")).toHaveText("3");
      await expect(page.locator("#delivery-summary")).toHaveText("2 pending");
      await expect(page.locator(".command .badge")).toHaveText(["Unconfirmed", "Dispatching", "Rejected"]);
      const saved = await page.request.get(`/api/commands/${commands[0].id}`);
      expect(saved.ok()).toBe(true);
      expect((await saved.json()).result.status).toBe("accepted");
      for (const command of commands.slice(2)) {
        await expect(page.locator(`.command[data-command-id="${command.id}"] .command-dismiss`)).toHaveCount(0);
      }
      await page.locator("#clear-deliveries").click();
      await expect(page.locator(".command .badge")).toHaveText(["Unconfirmed", "Dispatching"]);
      await expect(page.locator("#clear-deliveries")).toBeDisabled();
      await expect(page.locator("#message")).toHaveValue("Keep this unsent draft.");
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
      await control(request, "command-result", { commandId: commands[2].id, status: "completed" });
      await expect(page.locator(`.command[data-command-id="${commands[2].id}"] .command-dismiss`)).toBeVisible();
      await page.getByRole("button", { name: `Dismiss receipt ${commands[2].id}`, exact: true }).click();
      await expect(page.locator(".command .badge")).toHaveText(["Unconfirmed"]);
      await expect(page.locator("#delivery-summary")).toHaveText("1 pending");
      await expect(page.locator("#clear-deliveries")).toBeDisabled();
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await page.screenshot({ path: info.outputPath("unconfirmed-retained-dark.png") });
      expect((await control(request, "commands")).commands).toHaveLength(4);
    });
  });
}

test("sending and queued receipts are protected, and dismissing the last resolved receipt hides the panel", async ({ page, request }) => {
  let release;
  await page.route("**/api/commands", async (route) => {
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await login(page);
    await page.locator("#message").fill("A synthetic delayed receipt.");
    await page.locator("#message").press("Enter");
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator(".command .badge")).toHaveText("Submitting");
    await expect(page.locator(".command-dismiss")).toHaveCount(0);
    await expect(page.locator("#clear-deliveries")).toBeDisabled();
    release(); release = undefined;
    await expect(page.locator("#message")).toHaveValue("");
    await expect(page.locator(".command .badge")).toHaveText("Dispatching");
    await expect(page.locator(".command-dismiss")).toHaveCount(0);
    const command = (await control(request, "commands")).commands[0];
    await control(request, "command-result", { commandId: command.id, status: "accepted" });
    await expect(page.locator(".command-dismiss")).toHaveCount(1);
    if (!await page.locator("#command-list").isVisible()) await page.locator("#delivery-panel > summary").click();
    await page.getByRole("button", { name: `Dismiss receipt ${command.id}`, exact: true }).click();
    await expect(page.locator("#delivery-panel")).toBeHidden();
    await expect(page.locator("#delivery-count")).toHaveText("0");
    await expect(page.locator("#composer-feedback")).toBeHidden();
    const saved = await page.request.get(`/api/commands/${command.id}`);
    expect(saved.ok()).toBe(true);
    expect((await saved.json()).result.status).toBe("accepted");
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release?.(); }
});
