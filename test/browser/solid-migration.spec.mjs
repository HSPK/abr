import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, INPUT_CAPABILITIES } from "./fixtures.mjs";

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
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
}
test.beforeEach(async ({ request }) => {
  await control(request, "reset");
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "models", truncated: false, total: 2,
    rows: [{ id: "gpt-fixture", name: "Fixture model" }, { id: "fixture-next", name: "Next fixture model" }] } });
});

test("model changes submit a native control command without replacing a draft or claiming a new model", async ({ page, request }) => {
  await login(page);
  await expect(page.locator("#composer-model")).toHaveText("Fixture model");
  await page.locator("#message").fill("An existing draft");
  await expect(page.locator("#model-settings")).toBeEnabled();
  await page.locator("#model-settings").click();
  await expect(page.getByRole("dialog", { name: "Model selection" })).toBeVisible();
  await expect(page.locator(".modal, .dialog-backdrop")).toHaveCount(0);
  await page.getByRole("button", { name: "Next fixture model", exact: true }).click();
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect(page.locator("#message")).toHaveValue("An existing draft");
  await expect(page.locator("#composer-model")).toHaveText("Fixture model");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ kind: "slash", text: "/model fixture-next", sessionId: PAYMENTS, generation: "generation-1" });
  await expect(page.locator("#command-feedback")).toBeHidden();
});

test("inline model selection blocks a stale generation and keeps usage available without model controls", async ({ page, request }) => {
  await login(page);
  await page.locator("#model-settings").click();
  await page.getByRole("button", { name: "Next fixture model", exact: true }).click();
  await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
  await expect(page.getByRole("dialog", { name: "Model selection" })).toBeHidden();
  await expect(page.locator("#generation-notice")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await expect(page.locator("#composer-details")).toHaveCount(0);
  await control(request, "session", { id: PAYMENTS, patch: {
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false,
      input: { ...INPUT_CAPABILITIES, slashCommands: INPUT_CAPABILITIES.slashCommands.filter(command => command.name !== "model") } },
  } });
  await expect(page.locator("#model-settings")).toHaveAccessibleName("Context and token usage");
  await page.locator("#model-settings").click();
  await expect(page.locator(".usage-details")).toBeVisible();
  await expect(page.getByRole("button", { name: "Use model" })).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("sign-out removes reactive session metadata and drafts from the DOM", async ({ page }) => {
  await login(page);
  await page.locator("#message").fill("Private draft for the selected session");
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("");
  await expect(page.locator(".conversation-heading h1")).toBeEmpty();
  await expect(page.locator("#composer-model")).toHaveText("Model");
  await expect(page.locator(".session-card, .machine-row")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Payments API");
});

for (const width of [1440, 390]) {
  test(`sending retains no message log and modal focus is released at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    await login(page);
    await page.locator("#message").fill("A message sent using the visible button.");
    await page.locator("#message").press("Enter");
    await expect(page.locator("#message")).toHaveValue("");
    await expect(page.locator("#composer-feedback")).toBeHidden();
    await expect(page.locator("#delivery-dialog")).toHaveCount(0);
    await page.locator("#message").fill("Preserve my draft.");
    await page.locator("#message").click();
    await expect(page.locator("#message")).toBeFocused();
    await expect(page.locator("#message")).toHaveValue("Preserve my draft.");
    await page.locator(".tool-badge").click();
    await page.locator("#tool-dialog-close").click();
    await page.locator("#interrupt").click();
    if (width === 390) await page.getByRole("dialog", { name: "Stop current task?" }).getByRole("button", { name: "Stop" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await page.locator("#message").click();
    await expect(page.locator("#message")).toBeFocused();
    await expect.poll(async () => (await control(request, "commands")).commands.map(c => c.kind)).toEqual(["prompt", "interrupt"]);
  });
}
