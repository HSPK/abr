import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, MACHINE, MACHINE_HOSTNAME, OTHER_MACHINE_HOSTNAME } from "./fixtures.mjs";
import { openWorkspaceControls } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function setup(page, request, deferred = false, context = false) {
  await control(request, "reset", { deferCommands: deferred });
  await control(request, "session", { id: PAYMENTS, patch: { models: [
    { id: "gpt-fixture", name: "Fixture model" },
    { id: "other-model", name: "Other model", supportedReasoningEfforts: ["low", "medium", "high"],
      ...(context ? { contextWindowTokens: 1100000, contextTiers: [
        { id: "default", maxPromptTokens: 192000, contextWindowTokens: 256000 },
        { id: "long_context", maxPromptTokens: 936000, contextWindowTokens: 1000000 },
      ] } : {}) },
  ], ...(context ? { usage: { context: { currentTokens: 30000, tokenLimit: 256000, reportedAt: new Date().toISOString() } } } : {}) } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
async function choose(page) {
  await page.locator("#model-settings").click();
  await page.getByRole("button", { name: "Other model", exact: true }).click();
  await page.getByRole("radio", { name: "high", exact: true }).check();
}

async function expectEffortLabelsFit(picker) {
  const medium = picker.locator(".effort-label", { hasText: /medium/i });
  await expect(medium).toBeVisible();
  expect(await medium.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const check = el.parentElement.querySelector(".icon-check").getBoundingClientRect();
    return range.getClientRects().length === 1 && range.getBoundingClientRect().right <= check.left && el.scrollWidth <= el.clientWidth;
  })).toBe(true);
}

test("Settings reuses the chat picker and persists model, effort, and context for the selected machine only", async ({ page, request }, info) => {
  await setup(page, request, false, true);
  await openWorkspaceControls(page);
  const picker = page.locator("#settings-launch-model");
  const save = model => page.waitForResponse(response => response.url().endsWith(`/machines/${MACHINE}/workspace`) &&
    response.request().postDataJSON()?.settings?.defaultModel === model);
  await expect(picker).toBeEnabled();
  const layout = await page.locator("#settings-app-heading").boundingBox();
  await picker.click();
  const popup = page.getByRole("dialog", { name: "Default model selection" });
  await expect(popup).toBeFocused();
  await popup.getByRole("searchbox", { name: "Search models" }).fill("other");
  await popup.getByRole("button", { name: "Other model", exact: true }).click();
  await popup.getByRole("radio", { name: "high", exact: true }).check();
  await expectEffortLabelsFit(popup);
  expect(await page.locator("#settings-app-heading").boundingBox()).toEqual(layout);
  await popup.getByRole("radio", { name: "1M", exact: true }).check();
  const saved = save("other-model");
  await popup.getByRole("button", { name: "Use model" }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON().settings).toMatchObject({ defaultReasoningEffort: "high", defaultContextTier: "long_context" });
  const machine = page.locator("#settings-launch-machine");
  await machine.click();
  await page.getByRole("option", { name: OTHER_MACHINE_HOSTNAME }).click();
  await expect(picker).toHaveText("Copilot default");
  await machine.click();
  await page.getByRole("option", { name: MACHINE_HOSTNAME }).click();
  await expect(picker).toHaveText("Other model");
  await picker.click();
  await expect(popup.getByRole("radio", { name: "high", exact: true })).toBeChecked();
  await expect(popup.getByRole("radio", { name: "1M", exact: true })).toBeChecked();
  await page.screenshot({ path: info.outputPath("default-model.png"), animations: "disabled", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(popup).toBeInViewport({ ratio: 1 });
  await popup.evaluate(el => el.style.setProperty("--text-caption", "14px"));
  await expectEffortLabelsFit(popup);
  await page.screenshot({ path: info.outputPath("default-model-mobile.png"), animations: "disabled", fullPage: true });
  await popup.getByRole("radio", { name: "low", exact: true }).check();
  await page.keyboard.press("Escape");
  await expect(picker).toBeFocused();
  await picker.click();
  await expect(popup.getByRole("radio", { name: "high", exact: true })).toBeChecked();
  const cleared = save(null);
  await popup.getByRole("button", { name: "Copilot default", exact: true }).click();
  await popup.getByRole("button", { name: "Use model" }).click();
  const clearResponse = await cleared;
  expect(clearResponse.ok()).toBe(true);
  expect(clearResponse.request().postDataJSON().settings).toMatchObject({ defaultReasoningEffort: null, defaultContextTier: null });
  await page.keyboard.press("Escape");
  await expect(page.locator("#composer-model")).toHaveText("Fixture model");
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("Copilot account defaults use the machine picker without changing the active chat", async ({ page, request }) => {
  await setup(page, request, false, true);
  await openWorkspaceControls(page);
  await page.getByRole("button", { name: "GitHub Copilot", exact: true }).click();
  await page.getByRole("button", { name: "Choose default model" }).click();
  const popup = page.getByRole("dialog", { name: "Default model selection" });
  await popup.getByRole("button", { name: "Other model", exact: true }).click();
  await popup.getByRole("button", { name: "Use model" }).click();
  await expect(popup).toBeHidden();
  await expect(page.locator("#agent-model")).toHaveValue("other-model");
  await page.locator(".agent-settings").getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator("#agent-model")).toHaveValue("");
  await page.locator("#agent-access").click();
  await page.getByRole("option", { name: "Custom API" }).click();
  await expect(page.locator("#agent-model-picker")).toHaveCount(0);
  await page.locator("#agent-model").fill("vendor/custom");
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("the full settings model picker keeps Apply accessible inside the desktop dialog", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await setup(page, request);
  await largeCatalog(request);
  await openWorkspaceControls(page);
  await page.locator("#settings-launch-model").click();
  const popup = page.getByRole("dialog", { name: "Default model selection" });
  await popup.getByRole("button", { name: "Reasoning model", exact: true }).click();
  await popup.getByRole("radio", { name: "medium", exact: true }).check();
  await expectEffortLabelsFit(popup);
  await page.screenshot({ path: info.outputPath("settings-full-model.png"), fullPage: true, animations: "disabled" });
  await expect(popup.getByRole("button", { name: "Use model" })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-launch-model")).toBeFocused();
});

test("new chat inherits the machine model, effort and context but can explicitly choose auto", async ({ page, request }) => {
  await setup(page, request, false, true);
  await page.locator("#session-add").click();
  await page.locator("#message").fill("Use my draft choice");
  await openWorkspaceControls(page);
  await page.locator("#settings-launch-model").click();
  const popup = page.getByRole("dialog", { name: "Default model selection" });
  await popup.getByRole("button", { name: "Other model" }).click();
  await popup.getByRole("radio", { name: "high", exact: true }).check();
  await popup.getByRole("radio", { name: "1M", exact: true }).check();
  const saved = page.waitForResponse(r => r.request().postDataJSON()?.operation === "session-launch-settings");
  await popup.getByRole("button", { name: "Use model" }).click();
  expect((await saved).ok()).toBe(true);
  await page.getByRole("button", { name: "Close settings" }).click();
  const label = page.locator("#composer-model");
  await expect(label).toHaveText("Other model");
  await page.locator("#draft-machine").click();
  await page.getByRole("option", { name: OTHER_MACHINE_HOSTNAME }).click();
  await expect(label).toHaveText("auto");
  await page.locator("#draft-machine").click();
  await page.getByRole("option", { name: MACHINE_HOSTNAME }).click();
  await expect(label).toHaveText("Other model");
  await page.locator("#model-settings").click();
  await expect(page.getByRole("button", { name: "Other model" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("radio", { name: "high", exact: true })).toBeChecked();
  await expect(page.getByRole("radio", { name: "1M", exact: true })).toBeChecked();
  await page.getByRole("button", { name: "auto", exact: true }).click();
  await page.getByRole("button", { name: "Use model" }).click();
  await expect(label).toHaveText("auto");
  expect((await control(request, "commands")).commands).toEqual([]);
  await page.locator("#send").click();
  await expect.poll(async () => (await control(request, "commands")).commands).toMatchObject([
    { kind: "slash", text: "/model auto" }, { kind: "prompt", text: "Use my draft choice" },
  ]);
});

test("Settings can still save a model on daemons without default effort and context", async ({ page, request }) => {
  await setup(page, request, false, true);
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    const response = await route.fetch();
    const data = await response.json();
    delete data.settings.defaultReasoningEffort;
    delete data.settings.defaultContextTier;
    await route.fulfill({ json: data });
  });
  await openWorkspaceControls(page);
  await page.getByRole("button", { name: "Default model", exact: true }).click();
  const popup = page.getByRole("dialog", { name: "Default model selection" });
  await popup.getByRole("button", { name: "Other model", exact: true }).click();
  await expect(popup.getByRole("radio")).toHaveCount(0);
  const saved = page.waitForRequest(request => request.postDataJSON()?.operation === "session-launch-settings");
  await popup.getByRole("button", { name: "Use model" }).click();
  const { settings } = (await saved).postDataJSON();
  expect(settings.defaultModel).toBe("other-model");
  expect(settings).not.toHaveProperty("defaultReasoningEffort");
  expect(settings).not.toHaveProperty("defaultContextTier");
});

test("a deferred model change surfaces the native queue instead of implying success", async ({ page, request }) => {
  await setup(page, request, true);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
  await choose(page);
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const [command] = (await control(request, "commands")).commands;
  await control(request, "command-result", { commandId: command.id, status: "accepted", output: "Model change queued; active model unchanged." });
  const picker = page.locator("#model-settings");
  await expect(picker).toHaveAccessibleDescription(/Waiting for the current turn to finish/);
  await expect(page.locator("#composer-feedback")).toBeHidden();
  await expect(page.locator("#composer-model")).toHaveText("Fixture model");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(picker.locator(".icon-clock")).toBeVisible();
  await control(request, "session", { id: PAYMENTS, patch: { model: "other-model", modelName: "Other model", reasoningEffort: "high" } });
  await expect(page.locator("#composer-model")).toHaveText("Other model");
  await expect(picker.locator(".icon-chevron")).toBeVisible();
});

test("a successful model change updates the model label without a success panel", async ({ page, request }) => {
  await setup(page, request, true);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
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

for (const touch of [false, true]) test.describe(`model wait on ${touch ? "phone" : "desktop"}`, () => {
  test.use({ viewport: { width: touch ? 390 : 1440, height: 844 }, hasTouch: touch, isMobile: touch });
  test("only differing settings show a clock, without resizing the conversation", async ({ page, request }, info) => {
    await setup(page, request, true, true);
    const { capabilities } = (await control(request, "commands")).sessions.find(session => session.id === PAYMENTS);
    await control(request, "session", { id: PAYMENTS, patch: {
      capabilities: { ...capabilities, input: { ...capabilities.input, promptModel: true } },
      model: "other-model", modelName: "Other model", reasoningEffort: "low", contextTier: "default",
    } });
    await expect(page.locator("#composer-model")).toHaveText("Other model");
    await choose(page);
    await page.getByRole("radio", { name: "1M", exact: true }).check();
    await page.getByRole("button", { name: "Use model" }).click();
    const picker = page.locator("#model-settings");
    const layout = () => page.locator("#events, #message-form, #model-settings").evaluateAll(elements =>
      elements.map(el => el.getBoundingClientRect().toJSON()));
    const send = async text => {
      await page.locator("#message").fill(text);
      const button = page.locator("#send");
      if (touch) await button.tap();
      else await button.click();
      await expect(page.locator(".local-message-status").last()).toHaveText("Pending");
    };
    await page.evaluate(() => document.fonts.ready);
    const before = await layout();
    await send("Change settings");
    await expect(picker.locator(".icon-clock")).toBeVisible();
    await expect(page.locator("#composer-feedback")).toBeHidden();
    expect(await layout()).toEqual(before);
    await page.screenshot({ path: info.outputPath("model-wait.png"), fullPage: true });
    await control(request, "session", { id: PAYMENTS, patch: { reasoningEffort: "high", contextTier: "long_context" } });
    await expect(picker.locator(".icon-chevron")).toBeVisible();
    await send("Keep settings");
    await page.waitForTimeout(550);
    await expect(picker.locator(".icon-chevron")).toBeVisible();
    await expect(page.locator("#composer-feedback")).toBeHidden();
    expect(await layout()).toEqual(before);
    const { commands } = await control(request, "commands");
    expect(commands.map(command => command.model)).toEqual(Array(2).fill({ id: "other-model", effort: "high", tier: "long_context" }));
  });
});

test("choosing a model only affects future sends and each queued message keeps its own choice", async ({ page, request }) => {
  await setup(page, request, true);
  const { capabilities } = (await control(request, "commands")).sessions.find(session => session.id === PAYMENTS);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running",
    capabilities: { ...capabilities, input: { ...capabilities.input, promptModel: true } } } });
  await page.locator("#message").fill("First queued message");
  await choose(page);
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect(page.locator("#composer-model")).toHaveText("Other model");
  await expect(page.locator("#message")).toHaveValue("First queued message");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#input-mode").click();
  await page.locator("#send").click();
  await expect(page.locator("#model-settings")).toHaveAccessibleDescription(/Waiting to send with the selected model/);
  await expect(page.locator("#composer-feedback")).toBeHidden();
  await page.locator("#model-settings").click();
  await page.getByRole("button", { name: "Fixture model", exact: true }).click();
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await page.locator("#message").fill("Second queued message");
  await page.locator("#send").click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(2);
  const { commands } = await control(request, "commands");
  expect(commands).toMatchObject([
    { kind: "prompt", mode: "enqueue", text: "First queued message", model: { id: "other-model", effort: "high" } },
    { kind: "prompt", mode: "enqueue", text: "Second queued message", model: { id: "gpt-fixture" } },
  ]);
  await page.locator("#message").fill("A newer draft");
  await control(request, "command-result", { commandId: commands[0].id, status: "rejected", error: "Could not confirm the selected model." });
  await expect(page.locator(`[data-command-id="${commands[0].id}"][data-state="rejected"]`)).toHaveText("Not sent");
  await expect(page.locator("#events")).toContainText("First queued message");
  await expect(page.locator("#message")).toHaveValue("A newer draft");
  await page.getByRole("button", { name: "Retry unsent message" }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(3);
  const retried = (await control(request, "commands")).commands[2];
  expect(retried).toMatchObject({ ...commands[0], id: retried.id });
  expect(retried.id).not.toBe(commands[0].id);
  await expect(page.locator("#message")).toHaveValue("A newer draft");
  await control(request, "command-result", { commandId: retried.id, status: "rejected", error: "Still unavailable" });
  await page.getByRole("button", { name: "Dismiss unsent message" }).click();
  await expect(page.locator("#events")).not.toContainText("First queued message");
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

for (const width of [1440, 390, 320]) test(`context selection preserves draft and shows only confirmed active capacity at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request, true, true);
  await page.locator("#message").fill("Keep my unsent draft");
  await choose(page);
  await expect(page.locator(".model-summary")).toBeHidden();
  const choices = page.getByRole("radiogroup", { name: "Context length", exact: true });
  await expect(page.locator(".model-context-options")).not.toContainText("Apply to change context.");
  await expect(page.locator(".model-context-options")).not.toContainText("Pricing may vary");
  await expect(choices.getByRole("radio", { name: "Auto", exact: true })).toBeChecked();
  await expect(choices.getByRole("radio", { name: "256K", exact: true })).toBeVisible();
  const selector = choices.getByRole("radio", { name: "1M", exact: true });
  await selector.check();
  await expect(selector).toBeChecked();
  const chipRows = await choices.locator("label").evaluateAll(items => items.map(item => item.getBoundingClientRect().y));
  expect(new Set(chipRows).size).toBe(1);
  const contextBox = await choices.boundingBox();
  const contextLabel = await page.getByRole("heading", { name: "Context length", exact: true }).boundingBox();
  expect(contextLabel.y + contextLabel.height / 2).toBeCloseTo(contextBox.y + contextBox.height / 2, 0);
  const search = await page.getByRole("searchbox", { name: "Search models" }).boundingBox();
  const effortLabel = await page.getByRole("heading", { name: "Effort", exact: true }).boundingBox();
  expect(search.y + search.height / 2).toBeCloseTo(effortLabel.y + effortLabel.height / 2, 0);
  const applyBox = await page.getByRole("button", { name: "Use model", exact: true }).boundingBox();
  const usage = page.locator("#usage-toggle");
  const usageBox = await usage.boundingBox();
  expect(usageBox.y).toBeGreaterThan(contextBox.y + contextBox.height);
  expect(applyBox.x).toBeGreaterThan(usageBox.x + usageBox.width);
  expect(usageBox.y + usageBox.height / 2).toBeCloseTo(applyBox.y + applyBox.height / 2, 0);
  const box = await page.locator(".model-popover").boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  await page.screenshot({ path: info.outputPath("context-length-picker.png"), animations: "disabled" });
  await usage.press("Enter");
  await expect(page.getByLabel("Current context length: 256,000 tokens", { exact: true })).toBeVisible();
  const back = page.getByRole("button", { name: "Back to model selection" });
  await expect(back).toBeFocused();
  await back.press("Enter");
  await expect(usage).toBeFocused();
  await expect(selector).toBeChecked();
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands[0]).toMatchObject({
    kind: "slash", text: "/model other-model --reasoning high --context long_context", sessionId: PAYMENTS, generation: "generation-1",
  });
  await page.locator("#model-settings").click();
  await expect(page.getByLabel("Current context length: 256,000 tokens", { exact: true })).toBeVisible();
  await control(request, "command-result", { commandId: commands[0].id, status: "completed", output: "Current model: other-model\nContext tier: long_context" });
  await control(request, "session", { id: PAYMENTS, patch: { model: "other-model", modelName: "Other model", contextTier: "long_context",
    usage: { context: { currentTokens: 30000, tokenLimit: 1000000, reportedAt: new Date().toISOString() } } } });
  await expect(page.getByLabel("Current context length: 1,000,000 tokens", { exact: true })).toHaveText("1M");
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("Keep my unsent draft");
  await page.locator("#model-settings").click();
  await expect(selector).toBeChecked();
  await page.getByRole("button", { name: "Fixture model", exact: true }).click();
  await expect(selector).toBeHidden();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("context confirmation rejection retains the old capacity and never resends after refresh", async ({ page, request }) => {
  await setup(page, request, true, true);
  await choose(page);
  await page.getByRole("radiogroup", { name: "Context length", exact: true }).getByRole("radio", { name: "256K", exact: true }).check();
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands[0].text).toBe("/model other-model --reasoning high --context default");
  await control(request, "command-result", { commandId: commands[0].id, status: "rejected",
    error: "Model switch needs confirmation in the local Copilot terminal. No approval was supplied by erga." });
  await expect(page.locator("#command-feedback")).toContainText("No approval was supplied by erga.");
  await page.locator("#model-settings").click();
  await page.locator("#usage-toggle").click();
  await expect(page.getByLabel("Current context length: 256,000 tokens", { exact: true })).toBeVisible();
  await page.reload();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("context buttons support keyboard selection and Auto does not send an explicit tier", async ({ page, request }) => {
  await setup(page, request, true, true);
  await page.locator("#message").fill("Keep my draft");
  await choose(page);
  const choices = page.getByRole("radiogroup", { name: "Context length", exact: true });
  const automatic = choices.getByRole("radio", { name: "Auto", exact: true });
  await automatic.focus();
  await page.keyboard.press("ArrowRight");
  await expect(choices.getByRole("radio", { name: "256K", exact: true })).toBeChecked();
  await page.keyboard.press("ArrowRight");
  await expect(choices.getByRole("radio", { name: "1M", exact: true })).toBeChecked();
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await automatic.check();
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands[0].text).toBe("/model other-model --reasoning high");
  await expect(page.locator("#message")).toHaveValue("Keep my draft");
});

test("missing tier capacities never become invented numeric choices", async ({ page, request }) => {
  await setup(page, request);
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "models", total: 3, truncated: false, rows: [
    { id: "gpt-fixture", name: "Fixture model" },
    { id: "maximum-only", name: "Maximum only", contextWindowTokens: 1050000 },
    { id: "unnumbered", name: "Unnamed capacities", contextTiers: [
      { id: "default", maxPromptTokens: 192000 }, { id: "long_context", maxPromptTokens: 936000 },
    ] },
  ] } });
  await page.locator("#model-settings").click();
  await page.getByRole("button", { name: "Maximum only", exact: true }).click();
  await expect(page.locator(".context-capacity-label")).toHaveText("1.05M max");
  await expect(page.locator(".model-context-options")).not.toContainText("No selectable sizes reported.");
  await expect(page.getByRole("radiogroup", { name: "Context length", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Unnamed capacities", exact: true }).click();
  const choices = page.getByRole("radiogroup", { name: "Context length", exact: true });
  await expect(choices.getByRole("radio")).toHaveCount(3);
  await expect(choices.getByRole("radio", { name: "Default", exact: true })).toBeVisible();
  await expect(choices.getByRole("radio", { name: "Long", exact: true })).toBeVisible();
  await expect(choices).not.toContainText(/\d+[KM]/);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

async function largeCatalog(request) {
  const rows = [
    { id: "gpt-fixture", name: "Fixture model" },
    { id: "reasoning-target", name: "Reasoning model", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      contextTiers: [{ id: "default", contextWindowTokens: 256000 }, { id: "long_context", contextWindowTokens: 1000000 }] },
    ...Array.from({ length: 30 }, (_, index) => ({ id: `catalog-${index}`, name: `Catalog model ${index}` })),
  ];
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "models", rows, total: rows.length, truncated: false } });
}

test("opening reveals the current model in the refreshed catalog without focusing search", async ({ page, request }) => {
  await setup(page, request);
  const rows = Array.from({ length: 24 }, (_, index) => ({ id: `model-${index}`, name: `Model ${index}` }));
  rows[18] = { id: "gpt-fixture", name: "Fixture model" };
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "models", rows, total: rows.length, truncated: false } });
  await page.locator("#model-settings").click();
  const list = page.locator(".model-options");
  await expect(list.getByRole("button")).toHaveCount(rows.length);
  await expect(list).toHaveAttribute("aria-busy", "false");
  await expect(list.getByRole("button", { name: "Fixture model", pressed: true })).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".model-popover")).toBeFocused();
  await expect(page.getByRole("button", { name: "Use model" })).toBeDisabled();
});

test("returning from Usage keeps the model list at the user's reading position", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page, request);
  await largeCatalog(request);
  await page.locator("#model-settings").click();
  const list = page.locator(".model-options");
  await expect(list.getByRole("button")).toHaveCount(32);
  await expect(list).toHaveAttribute("aria-busy", "false");
  await expect(list).toHaveCSS("overscroll-behavior-y", "none");
  const bottom = await list.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  expect(bottom).toBeGreaterThan(0);
  await page.locator("#usage-toggle").click();
  await expect(list).toBeHidden();
  await page.locator("#usage-back").click();
  await expect(page.locator("#usage-toggle")).toBeFocused();
  await list.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await list.evaluate(el => el.scrollTop)).toBe(bottom);
});

for (const [width, height] of [[1440, 900], [390, 844], [320, 640], [800, 480]]) {
  test(`only models scroll while all effort settings remain visible at ${width}x${height}`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height });
    await setup(page, request);
    await largeCatalog(request);
    await page.locator("#model-settings").click();
    await expect(page.locator(".model-option")).toHaveCount(32);
    await expect(page.locator(".model-options")).toHaveAttribute("aria-busy", "false");
    const reasoning = page.getByRole("button", { name: "Reasoning model", exact: true });
    await reasoning.click({ trial: true });
    const initial = await page.locator(".model-popover").boundingBox();
    const search = await page.locator(".model-search").boundingBox();
    const first = await page.locator(".model-option").first().boundingBox();
    expect(first.y - search.y - search.height).toBeCloseTo(4, 0);
    expect(first.y).toBeCloseTo((await page.locator(".model-picker-grid .model-unavailable").boundingBox()).y, 0);
    await reasoning.click();
    await expectEffortLabelsFit(page.locator(".model-popover"));
    expect(await page.locator(".model-popover").boundingBox()).toEqual(initial);
    const options = page.locator(".model-options"), efforts = page.getByRole("radiogroup", { name: "Reasoning effort", exact: true });
    await expect(efforts.getByRole("radio")).toHaveCount(6);
    const before = await efforts.boundingBox();
    const rows = await options.evaluate(element => {
      const list = element.getBoundingClientRect();
      return [...element.querySelectorAll(".model-option")].map(item => item.getBoundingClientRect())
        .filter(row => row.bottom > list.top && row.top < list.bottom);
    });
    const firstEffort = await efforts.locator(".effort-option").first().boundingBox();
    expect(rows).toHaveLength(6);
    expect(rows[0].top).toBeCloseTo(firstEffort.y, 0);
    expect(rows.at(-1).bottom).toBeCloseTo(before.y + before.height, 0);
    const overflow = await page.locator(".reasoning-choices").evaluate(element => element.scrollHeight - element.clientHeight);
    expect(overflow).toBeLessThanOrEqual(1);
    for (const radio of await efforts.getByRole("radio").all()) await expect(radio).toBeInViewport({ ratio: 1 });
    await options.hover();
    await page.mouse.wheel(0, 500);
    await expect.poll(() => options.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    const after = await efforts.boundingBox();
    expect(after).toEqual(before);
    const panel = await page.locator(".model-popover").boundingBox();
    expect(panel.y).toBeGreaterThanOrEqual(0);
    expect(panel.y + panel.height).toBeLessThanOrEqual(height);
    await expect(page.getByRole("searchbox", { name: "Search models" })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Use model", exact: true })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("model-search-fixed-effort.png"), animations: "disabled" });
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
}

test("model search matches names and IDs without changing selection, effort, context or drafts", async ({ page, request }) => {
  await setup(page, request);
  await largeCatalog(request);
  await page.locator("#message").fill("Keep my unsent draft");
  await page.locator("#input-mode").click();
  await page.locator("#model-settings").click();
  const search = page.getByRole("searchbox", { name: "Search models" });
  await expect(page.locator(".model-popover")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(search).toBeFocused();
  await expect(page.locator(".model-option")).toHaveCount(32);
  const listHeight = await page.locator(".model-options").evaluate(el => el.clientHeight);
  await search.fill(" REASONING-TARGET ");
  await expect(page.locator(".model-options .model-option")).toHaveCount(1);
  await expect(page.locator(".model-options")).toHaveJSProperty("clientHeight", listHeight);
  await search.press("Enter");
  await expect(page.getByRole("button", { name: "Reasoning model", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("radio", { name: "max", exact: true }).check();
  await page.getByRole("radio", { name: "1M", exact: true }).check();
  await search.fill("MODEL 29");
  await expect(page.locator(".model-options .model-option")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Catalog model 29", exact: true })).toBeVisible();
  await expect(page.getByRole("radio", { name: "max", exact: true })).toBeChecked();
  await expect(page.getByRole("radio", { name: "1M", exact: true })).toBeChecked();
  await search.fill("no-such-model");
  await expect(page.locator(".model-options")).toContainText("No matching models");
  await expect(page.locator(".model-options")).toHaveJSProperty("clientHeight", listHeight);
  await search.press("Enter");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await search.fill("");
  await expect(page.getByRole("button", { name: "Reasoning model", exact: true })).toHaveAttribute("aria-pressed", "true");
  await search.press("ArrowDown");
  await expect(page.getByRole("button", { name: "Fixture model", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0].text).toBe("/model reasoning-target --reasoning max --context long_context");
  await expect(page.locator("#message")).toHaveValue("Keep my unsent draft");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
});
