import { test, expect } from "@playwright/test";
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
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
}

test("Enter sends, Shift+Enter adds a newline, and no send or command button remains", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await expect(page.locator("#send, #slash-toggle")).toHaveCount(0);
  await expect(page.locator("#message-form")).not.toContainText("/ Commands");
  const input = page.locator("#message");
  await expect(input).toHaveAttribute("placeholder", "Message");
  await input.fill("First line");
  await input.press("Shift+Enter");
  await input.press("l");
  await expect(input).toHaveValue("First line\nl");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await input.press("Enter");
  await expect(input).toHaveValue("");
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ kind: "prompt", text: "First line\nl", sessionId: PAYMENTS, generation: "generation-1", mode: "immediate" });
});

test("IME confirmation, key code 229 and held Enter never submit a draft", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  const input = page.locator("#message");
  await input.fill("A composed draft");
  await input.dispatchEvent("compositionstart");
  await input.dispatchEvent("keydown", { key: "Enter" });
  await input.dispatchEvent("compositionend");
  await input.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await input.dispatchEvent("keydown", { key: "Enter", repeat: true });
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await expect(input).toHaveValue("A composed draft");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("an incomplete slash completes on Enter and an exact command sends on the next Enter", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await page.locator("#message").fill("/he");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("/help");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#message").press("Enter");
  await expect(page.locator(".command-output")).toContainText("Handled /help");
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ kind: "slash", text: "/help" });
});

test("a definitive adapter rejection restores untouched input and displays the reason", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  await page.locator("#message").fill("Input that must not disappear.");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
  await page.locator("#delivery-panel > summary").click();
  await expect(page.locator(".command .badge")).toHaveText("Dispatching");
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  await control(request, "command-result", { commandId: commands[0].id, status: "rejected", error: "This input mode is unavailable." });
  await expect(page.locator(".command")).toContainText("This input mode is unavailable.");
  await expect(page.locator("#message")).toHaveValue("Input that must not disappear.");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("late rejection never replaces a newer draft or another selected session", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  await page.locator("#message").fill("Original submitted input.");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await page.locator("#message").fill("Unrelated session draft.");
  const { commands } = await control(request, "commands");
  await control(request, "command-result", { commandId: commands[0].id, status: "rejected", error: "Input not sent." });
  await expect(page.locator(".command .badge")).toHaveText("Rejected");
  await expect(page.locator("#message")).toHaveValue("Unrelated session draft.");
});

test("normal sends stay immediate while Working and only explicit Queue enqueues", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await expect(page.locator(".session-card[aria-pressed=true] .card-status")).toHaveText("Working");
  await expect(page.locator("#input-mode")).toHaveValue("immediate");
  await expect(page.locator('#input-mode option[value="auto"]')).toHaveCount(0);
  for (const mode of ["immediate", "enqueue", "immediate"]) {
    await page.locator("#input-mode").selectOption(mode);
    await page.locator("#message").fill(`Input in ${mode} mode.`);
    await page.locator("#message").press("Enter");
    await expect(page.locator("#message")).toHaveValue("");
  }
  const { commands } = await control(request, "commands");
  expect(commands.map((command) => ({ kind: command.kind, mode: command.mode }))).toEqual([
    { kind: "prompt", mode: "immediate" }, { kind: "prompt", mode: "enqueue" }, { kind: "prompt", mode: "immediate" },
  ]);
  await page.locator("#delivery-panel > summary").click();
  await expect(page.locator(".command").filter({ hasText: "Queue accepted" })).toHaveCount(1);
});

test("native title updates replace fallback names without changing the draft or input mode", async ({ page, request }) => {
  await control(request, "reset");
  await control(request, "session", { id: PAYMENTS, patch: { title: "Copilot: payments" } });
  await login(page);
  await page.locator("#message").fill("Keep this unsent draft.");
  await expect(page.locator("#input-mode")).toHaveValue("immediate");
  await control(request, "session", { id: PAYMENTS, patch: { title: "Named foreground session" } });
  const selected = page.locator(".session-card[aria-pressed=true]");
  await expect(selected).toContainText("Named foreground session");
  await expect(selected).not.toContainText("Copilot: payments");
  await expect(selected).toHaveAttribute("data-session-id", PAYMENTS);
  await expect(page.locator("#message")).toHaveValue("Keep this unsent draft.");
  await expect(page.locator("#input-mode")).toHaveValue("immediate");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("slash commands have keyboard suggestions, use a distinct command kind and render output", async ({ page, request }, info) => {
  await control(request, "reset");
  await login(page);
  await page.locator("#message").fill("/mo");
  await expect(page.locator("#slash-suggestions")).toBeVisible();
  await expect(page.getByRole("option", { name: /\/model/ })).toBeVisible();
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("/model ");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#message").fill("/model");
  await page.locator("#message").press("Enter");
  await expect(page.locator(".command-output")).toContainText("Handled /model through the slash command API.");
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ kind: "slash", text: "/model", sessionId: PAYMENTS, generation: "generation-1" });
  expect(commands[0]).not.toHaveProperty("mode");
  await page.screenshot({ path: info.outputPath("slash-command-result.png") });
  await page.locator("#message").fill("/");
  await expect(page.locator("#slash-suggestions")).toBeVisible();
  await page.getByRole("option", { name: /\/help/ }).click();
  await expect(page.locator("#message")).toHaveValue("/help");
});

test("unsupported slash commands are never sent as prompts and IME Enter does not submit", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await page.locator("#message").fill("/allow-all");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await expect(page.locator("#input-help")).toContainText("not available remotely");
  await page.locator("#message").press("Control+Enter");
  await page.locator("#message").fill("!echo native shell");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await expect(page.locator("#input-help")).toContainText("local Copilot terminal");
  await page.locator("#message").fill("Read @src/server.ts");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await expect(page.locator("#input-help")).toContainText("ordinary text");
  await page.locator("#message").fill("Composing a message");
  await page.locator("#message").dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true });
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await expect(page.locator("#message")).toHaveValue("Composing a message");
});

test("input mode follows the draft generation and does not silently fall back when support changes", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await page.locator("#input-mode").selectOption("enqueue");
  await page.locator("#message").fill("Queued draft");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#input-mode")).toHaveValue("immediate");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#input-mode")).toHaveValue("enqueue");
  await expect(page.locator("#message")).toHaveValue("Queued draft");
  await control(request, "session", { id: PAYMENTS, patch: {
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false, input: { modes: ["auto"], defaultMode: "auto", slashCommands: [] } },
  } });
  await expect(page.locator("#input-help")).toContainText("mode is unavailable");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#input-mode").selectOption("auto");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
});

test("a late receipt resolves an unconfirmed command without resubmission", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  await page.locator("#message").fill("Wait for a real receipt.");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
  const { commands } = await control(request, "commands");
  await control(request, "command-result", { commandId: commands[0].id, status: "delivery_unknown", error: "Adapter receipt pending." });
  await expect(page.locator(".command .badge")).toHaveText("Unconfirmed");
  await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 180000; });
  await control(request, "command-result", { commandId: commands[0].id, status: "completed", output: "Confirmed late completion." });
  await expect(page.locator(".command .badge")).toHaveText("Handled");
  await expect(page.locator(".command-output")).toHaveText("Confirmed late completion.");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test.describe("touch input", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("slash completion and queue selection remain usable above the mobile composer", async ({ page, request }, info) => {
    await control(request, "reset");
    await login(page);
    await page.locator("#message").fill("/");
    await expect(page.locator("#slash-suggestions")).toBeVisible();
    const suggestion = page.getByRole("option", { name: /\/model/ });
    expect(await suggestion.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath("mobile-slash-completion.png") });
    await suggestion.tap();
    await page.locator("#message").press("Enter");
    await expect(page.locator(".command-output")).toContainText("slash command API");
    await page.locator("#message").fill("Explicit queued input");
    await page.locator("#input-mode").selectOption("enqueue");
    await page.locator("#message").press("Enter");
    await expect(page.locator(".command").filter({ hasText: "Queue accepted" })).toHaveCount(1);
    const { commands } = await control(request, "commands");
    expect(commands).toHaveLength(2);
    expect(commands[0].kind).toBe("slash");
    expect(commands[1].mode).toBe("enqueue");
  });
});
