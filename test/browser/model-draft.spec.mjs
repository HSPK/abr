import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function setup(page, request, deferred = false) {
  await control(request, "reset", { deferCommands: deferred });
  await control(request, "session", { id: PAYMENTS, patch: { models: [
    { id: "gpt-fixture", name: "Fixture model" },
    { id: "other-model", name: "Other model", supportedReasoningEfforts: ["low", "medium", "high"] },
  ] } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
async function choose(page) {
  await page.locator("#model-settings").click();
  await page.getByRole("button", { name: "Other model", exact: true }).click();
  await page.getByRole("radio", { name: "high", exact: true }).check();
}

test("a successful model change updates the model label without a success panel", async ({ page, request }) => {
  await setup(page, request, true);
  await page.locator("#message").fill("Keep this draft");
  await choose(page);
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  let command;
  await expect.poll(async () => { const data = await control(request, "commands"); command = data.commands[0]; return data.commands.length; }).toBe(1);
  const receipt = page.waitForResponse(async response => response.url().endsWith(`/api/commands/${command.id}`) &&
    response.status() === 200 && (await response.json()).result.status === "completed");
  await control(request, "command-result", { commandId: command.id, status: "completed", output: "Current model: other-model" });
  await receipt;
  await control(request, "session", { id: PAYMENTS, patch: { model: "other-model", modelName: "Other model" } });
  await expect(page.locator("#composer-model")).toHaveText("Other model");
  await expect(page.locator("#command-feedback")).toBeHidden();
  await expect(page.locator("#app")).not.toContainText("Current model:");
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
});

for (const width of [1440, 390]) test(`model Apply preserves the draft, caret and Queue at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  const draft = "Keep this draft exactly.\nAnd keep this second line.";
  await page.locator("#message").fill(draft);
  await page.locator("#input-mode").click();
  await page.locator("#message").evaluate(element => element.setSelectionRange(3, 9));
  await choose(page);
  expect((await page.locator(".model-popover").boundingBox()).width).toBeLessThanOrEqual(360);
  await page.screenshot({ path: info.outputPath("compact-model-with-draft.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  await expect(page.locator("#command-feedback")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue(draft);
  expect(await page.locator("#message").evaluate(element => [element.selectionStart, element.selectionEnd])).toEqual([3, 9]);
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  const { commands } = await control(request, "commands");
  expect(commands[0]).toMatchObject({ kind: "slash", text: "/model other-model --reasoning high", sessionId: PAYMENTS, generation: "generation-1" });
  expect(commands[0]).not.toHaveProperty("mode");
  await expect(page.locator("#composer-model")).toHaveText("Fixture model");
  await page.reload();
  await expect(page.locator("#message")).toHaveValue(draft);
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("pending and rejected model changes never send or replace the draft", async ({ page, request }) => {
  await setup(page, request, true);
  await page.locator("#message").fill("Original draft");
  await choose(page);
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  let command;
  await expect.poll(async () => { const data = await control(request, "commands"); command = data.commands[0]; return data.commands.length; }).toBe(1);
  await expect(page.locator("#message-form")).toHaveAttribute("aria-busy", "false");
  await page.locator("#message").fill("Newer draft, still private");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await page.locator("#message").press("Enter");
  expect((await control(request, "commands")).commands).toHaveLength(1);
  await control(request, "command-result", { commandId: command.id, status: "rejected", error: "Model requires local confirmation." });
  await expect(page.locator("#command-feedback")).toContainText("Model requires local confirmation.");
  await expect(page.locator("#message")).toHaveValue("Newer draft, still private");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await expect(page.locator("#draft-notice")).toBeHidden();
});

test("refresh during model Apply retains even a draft identical to the model command", async ({ page, request }) => {
  await setup(page, request);
  const draft = "/model other-model --reasoning high";
  await page.locator("#message").fill(draft);
  let release;
  await page.route("**/api/commands", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await choose(page);
    await page.getByRole("button", { name: "Use model", exact: true }).click();
    await expect.poll(() => typeof release).toBe("function");
    await page.reload();
    await expect(page.locator("#message")).toHaveValue(draft);
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release?.(); }
});
