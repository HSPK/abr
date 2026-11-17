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

test("network failure uses a short toast without a composer feedback panel or automatic resend", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  let attempts = 0;
  await page.route("**/api/commands", route => { attempts++; return route.abort("connectionfailed"); });
  await page.locator("#message").fill("Network failure fixture");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#toast")).toHaveText("Server unreachable");
  await expect(page.locator("#action-error")).toBeHidden();
  await expect(page.locator("#command-feedback")).toBeHidden();
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator(".local-message-error")).toHaveText("Delivery unconfirmed");
  expect(attempts).toBe(1);
});

test("Enter sends, Shift+Enter adds a newline, and there is no redundant Send button", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await expect(page.locator("#send, #slash-toggle")).toHaveCount(0);
  await expect(page.locator("#message-form")).not.toContainText("/ Commands");
  const input = page.locator("#message");
  await expect(input).toHaveAttribute("placeholder", "Message Copilot...");
  await expect(page.locator("#send-message")).toHaveCount(0);
  await input.fill("First line");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await input.press("Shift+Enter");
  await input.press("l");
  await expect(input).toHaveValue("First line\nl");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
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
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
});

test("visible model selection and usage use reported metadata without replacing drafts or leaking across sessions", async ({ page, request }, info) => {
  await control(request, "reset");
  const reportedAt = new Date().toISOString();
  await control(request, "session", { id: PAYMENTS, patch: {
    models: [{ id: "gpt-fixture", name: "Fixture model" }, { id: "other-model", name: "Other model" }],
    usage: { context: { currentTokens: 32000, tokenLimit: 100000, reportedAt },
      lastCall: { inputTokens: 800, outputTokens: 0, model: "gpt-fixture", reportedAt } },
  } });
  await login(page);
  await expect(page.locator("#composer-model")).toBeVisible();
  await expect(page.locator("#usage-toggle")).toHaveText("32%");
  await page.locator("#usage-toggle").click();
  await expect(page.locator("#composer-details")).toContainText("32,000 / 100,000");
  await expect(page.locator("#composer-details .usage-counts dd")).toHaveText(["— · —", "800 in / 0 out"]);
  await expect(page.locator(".modal, .dialog-backdrop")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("usage-details.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await page.locator("#model-settings").click();
  await page.screenshot({ path: info.outputPath("model-selector.png"), animations: "disabled" });
  await page.locator("#composer-details").getByRole("button", { name: "Other model", exact: true }).click();
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect(page.locator("#message")).toHaveValue("");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0]).toMatchObject({ kind: "slash", text: "/model other-model" });
  await page.locator("#message").fill("Preserve my draft.");
  await expect(page.locator("#model-settings")).toBeEnabled();
  await control(request, "session", { id: PAYMENTS, patch: { usage: {} } });
  await expect(page.locator("#usage-toggle")).toHaveText("Usage");
  await page.locator("#usage-toggle").click();
  await expect(page.locator("#composer-details")).not.toContainText("32,000");
  await expect(page.locator("#composer-details")).toContainText("has not been reported");
  await page.keyboard.press("Escape");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await page.locator("#usage-toggle").click();
  await expect(page.locator("#composer-details")).toContainText("Token usage has not been reported.");
  await expect(page.locator("#composer-details")).not.toContainText("800");
});

test("an incomplete slash completes on Enter and an exact command sends on the next Enter", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await page.locator("#message").fill("/he");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("/help");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#message").press("Enter");
  await expect(page.locator("#command-feedback")).toContainText("Handled /help");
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
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  await control(request, "command-result", { commandId: commands[0].id, status: "rejected", error: "This input mode is unavailable." });
  await expect(page.locator("#command-feedback")).toContainText("This input mode is unavailable.");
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
  await expect(page.locator("#command-feedback")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Unrelated session draft.");
});

test("normal sends stay immediate while Working and only explicit Queue enqueues", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await expect(page.locator(".session-card[aria-pressed=true] .session-indicator")).toHaveAttribute("aria-label", "Working");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator('#input-mode option[value="auto"]')).toHaveCount(0);
  for (const mode of ["immediate", "enqueue", "immediate"]) {
    if (await page.locator("#input-mode").getAttribute("aria-pressed") !== String(mode === "enqueue")) await page.locator("#input-mode").click();
    await page.locator("#message").fill(`Input in ${mode} mode.`);
    await page.locator("#message").press("Enter");
    await expect(page.locator("#message")).toHaveValue("");
  }
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(3);
  const { commands } = await control(request, "commands");
  expect(commands.map((command) => ({ kind: command.kind, mode: command.mode }))).toEqual([
    { kind: "prompt", mode: "immediate" }, { kind: "prompt", mode: "enqueue" }, { kind: "prompt", mode: "immediate" },
  ]);
  await expect(page.locator("#command-feedback")).toBeHidden();
});

test("native title updates replace fallback names without changing the draft or input mode", async ({ page, request }) => {
  await control(request, "reset");
  await control(request, "session", { id: PAYMENTS, patch: { title: "Copilot: payments" } });
  await login(page);
  await page.locator("#message").fill("Keep this unsent draft.");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "false");
  await control(request, "session", { id: PAYMENTS, patch: { title: "Named foreground session" } });
  const selected = page.locator(".session-card[aria-pressed=true]");
  await expect(selected).toContainText("Named foreground session");
  await expect(selected).not.toContainText("Copilot: payments");
  await expect(selected).toHaveAttribute("data-session-id", PAYMENTS);
  await expect(page.locator("#message")).toHaveValue("Keep this unsent draft.");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "false");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("slash commands have keyboard suggestions, use a distinct command kind and render output", async ({ page, request }, info) => {
  await control(request, "reset");
  await login(page);
  await page.locator("#message").fill("/comp");
  await expect(page.locator("#slash-suggestions")).toBeVisible();
  await expect(page.getByRole("option", { name: /\/compact/ })).toBeVisible();
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("/compact ");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#message").fill("/compact");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#command-feedback")).toContainText("Handled /compact through the slash command API.");
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ kind: "slash", text: "/compact", sessionId: PAYMENTS, generation: "generation-1" });
  expect(commands[0]).not.toHaveProperty("mode");
  await page.screenshot({ path: info.outputPath("slash-command-result.png") });
  await page.locator("#message").fill("/");
  await expect(page.locator("#slash-suggestions")).toBeVisible();
  await expect(page.getByRole("option", { name: /\/models?\b/ })).toHaveCount(0);
  await page.getByRole("option", { name: /\/help/ }).click();
  await expect(page.locator("#message")).toHaveValue("/help");
});

test("scheduling commands preserve arguments and never inherit Queue or become prompts", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await page.locator("#input-mode").click();
  const texts = ["/every 5m check tests\nand summarize failures", "/loop 1h check status", "/after 30m report", "/every", "/every stop 7"];
  for (const text of texts) {
    await page.locator("#message").fill(text);
    await expect(page.locator("#input-mode")).toBeDisabled();
    await page.locator("#message").press("Control+Enter");
    await expect(page.locator("#message")).toHaveValue("");
  }
  const { commands } = await control(request, "commands");
  expect(commands.map(({ kind, text, mode }) => ({ kind, text, mode })))
    .toEqual(texts.map(text => ({ kind: "slash", text, mode: undefined })));
  for (const text of ["/model", "/models"]) {
    await page.locator("#message").fill(text);
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
    await expect(page.locator("#slash-suggestions")).toBeHidden();
  }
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
  await page.locator("#input-mode").click();
  await page.locator("#message").fill("Queued draft");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "false");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#message")).toHaveValue("Queued draft");
  await control(request, "session", { id: PAYMENTS, patch: {
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false, input: { modes: ["auto"], defaultMode: "auto", slashCommands: [] } },
  } });
  await expect(page.locator("#input-help")).toContainText("mode is unavailable");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#input-mode").click();
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await control(request, "session", { id: PAYMENTS, patch: {
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false, input: { modes: ["immediate"], defaultMode: "immediate", slashCommands: [] } },
  } });
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await page.locator("#input-mode-reset").click();
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await expect(page.locator("#message")).toHaveValue("Queued draft");
});

test("a late receipt resolves an unconfirmed command without resubmission", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  await page.locator("#message").fill("Wait for a real receipt.");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  await control(request, "command-result", { commandId: commands[0].id, status: "delivery_unknown", error: "Adapter receipt pending." });
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator(".local-message-error")).toHaveText("Delivery unconfirmed");
  await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 180000; });
  await control(request, "command-result", { commandId: commands[0].id, status: "completed", output: "Confirmed late completion." });
  await expect(page.locator("#command-feedback")).toHaveText("Confirmed late completion.");
  await expect(page.locator(".local-message-error")).toHaveCount(0);
  await expect(page.locator("#draft-notice")).toBeHidden();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test.describe("touch input", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("slash completion and queue selection remain usable above the mobile composer", async ({ page, request }, info) => {
    await control(request, "reset");
    await login(page);
    await page.locator("#message").fill("/");
    await expect(page.locator("#slash-suggestions")).toBeVisible();
    const suggestion = page.getByRole("option", { name: /\/every/ });
    expect(await suggestion.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath("mobile-slash-completion.png") });
    await suggestion.tap();
    await expect(page.locator("#message")).toHaveValue("/every ");
    await page.locator("#message").fill("/every 5m check status");
    await page.locator("#message").press("Enter");
    await expect(page.locator("#command-feedback")).toContainText("slash command API");
    await page.locator("#message").fill("Explicit queued input");
    await page.locator("#input-mode").click();
    await page.locator("#message").press("Enter");
    await expect(page.locator("#message")).toHaveValue("");
    await expect(page.locator("#command-feedback")).toBeHidden();
    const { commands } = await control(request, "commands");
    expect(commands).toHaveLength(2);
    expect(commands[0].kind).toBe("slash");
    expect(commands[1].mode).toBe("enqueue");
  });
});
