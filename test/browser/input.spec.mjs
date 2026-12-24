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
}

test("typing batches composer measurements per frame while updating the draft immediately", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  const result = await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const input = document.getElementById("message");
    const measure = document.querySelector(".composer-measure");
    input.value = "输入";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    let reads = 0;
    Object.defineProperty(measure, "scrollHeight", { configurable: true, get() {
      reads++;
      return Reflect.get(Element.prototype, "scrollHeight", this);
    } });
    const observer = new MutationObserver(() => {});
    for (const id of ["message", "input-mode", "slash-suggestions", "character-count"]) {
      observer.observe(document.getElementById(id), { attributes: true, childList: true, characterData: true, subtree: true });
    }
    let unchangedControlWrites = 0;
    for (const ch of "中文输入") {
      input.setRangeText(ch, input.value.length, input.value.length, "end");
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch, inputType: "insertText" }));
      unchangedControlWrites += observer.takeRecords().length;
      await new Promise(requestAnimationFrame);
    }
    observer.disconnect();
    const shortReads = reads;
    for (let i = 0; i < 20; i++) {
      input.value = `Draft ${i}\n`.repeat(4);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const immediate = { value: input.value, canSend: document.getElementById("message-form").dataset.canSend };
    await new Promise(requestAnimationFrame);
    delete measure.scrollHeight;
    return { reads, shortReads, unchangedControlWrites, immediate, height: input.getBoundingClientRect().height };
  });
  expect(result.shortReads).toBe(0);
  expect(result.unchangedControlWrites).toBe(0);
  expect(result.reads).toBe(1);
  expect(result.immediate).toEqual({ value: "Draft 19\n".repeat(4), canSend: "true" });
  expect(result.height).toBeGreaterThan(80);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("line breaks and clearing resize the draft before the next frame", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  const sizes = await page.locator("#message").evaluate(async input => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const initial = input.clientHeight;
    for (let line = 0; line < 4; line++) {
      input.setRangeText("line\n", input.value.length, input.value.length, "end");
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertLineBreak" }));
    }
    await Promise.resolve();
    const expanded = input.clientHeight;
    input.value = "";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    await Promise.resolve();
    return { initial, expanded, cleared: input.clientHeight };
  });
  expect(sizes.expanded).toBeGreaterThan(sizes.initial);
  expect(sizes.cleared).toBe(sizes.initial);
});

for (const width of [1440, 390]) test(`capped drafts skip duplicate layout and shrink after deletion at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset");
  await login(page);
  const input = page.locator("#message");
  await input.evaluate(element => { element.style.scrollbarWidth = "none"; });
  await input.fill("中文 draft ".repeat(2000));
  await expect(input).toHaveCSS("overflow-y", "auto");
  const result = await input.evaluate(async element => {
    await document.fonts.ready;
    const frame = () => new Promise(requestAnimationFrame);
    await frame();
    await frame();
    const measure = document.querySelector(".composer-measure");
    let reads = 0;
    Object.defineProperty(measure, "scrollHeight", { configurable: true, get() {
      reads++;
      return Reflect.get(Element.prototype, "scrollHeight", this);
    } });
    const height = element.clientHeight;
    for (const ch of "输入\nabc") {
      element.setRangeText(ch, element.value.length, element.value.length, "end");
      element.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch, inputType: "insertText" }));
      await frame();
    }
    delete measure.scrollHeight;
    return { reads, height, after: element.clientHeight };
  });
  expect(result.reads).toBe(0);
  expect(result.after).toBe(result.height);
  await input.fill("短草稿");
  await expect(input).toHaveCSS("overflow-y", "hidden");
  expect(await input.evaluate(element => element.clientHeight)).toBeLessThan(result.height);
});

test("manual height skips duplicate layout for multiline pastes and still tracks overflow and reset", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  const input = page.locator("#message"), grip = page.locator("#composer-resize");
  await grip.press("End");
  const manual = await input.evaluate(element => element.clientHeight);
  await input.fill("abc中文 input\n".repeat(80));
  await expect(input).toHaveCSS("overflow-y", "auto");
  await input.evaluate(element => {
    element.style.scrollbarWidth = "thin";
    const measure = document.querySelector(".composer-measure");
    window.measureReads = 0;
    Object.defineProperty(measure, "scrollHeight", { configurable: true, get() {
      window.measureReads++;
      return Reflect.get(Element.prototype, "scrollHeight", this);
    } });
  });
  await page.keyboard.insertText("继续输入");
  await input.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => window.measureReads)).toBe(0);
  await input.fill("短草稿");
  await expect(input).toHaveCSS("overflow-y", "hidden");
  expect(await input.evaluate(element => element.clientHeight)).toBe(manual);
  await grip.press("Enter");
  await expect(input).toHaveCSS("height", "44px");
});

test("a failed submission shows visible delivery text without declaring the healthy connection offline or resending", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  let attempts = 0;
  await page.route("**/api/commands", route => { attempts++; return route.abort("connectionfailed"); });
  await page.locator("#message").fill("Network failure fixture");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#action-error")).toBeHidden();
  await expect(page.locator("#command-feedback")).toBeHidden();
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator(".local-message-error")).toHaveText("Confirming delivery");
  await expect(page.locator("#toast")).toBeHidden();
  await expect(page.locator(".local-message-error .visually-hidden, .local-message-error .ui-icon")).toHaveCount(0);
  await expect(page.locator("#connection-status")).toHaveClass("connection-dot connected");
  expect(attempts).toBe(1);
});

test("storage failures are not network failures and receipt reads recover without a new submission", async ({ page, request }, info) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  let submissions = 0, reads = 0, readable = false;
  await page.route("**/api/commands", async route => {
    submissions++;
    await route.fetch();
    await route.fulfill({ status: 503, json: { code: "storage_unavailable", error: "Metadata persistence timed out." } });
  });
  await page.route("**/api/commands/*", async route => {
    reads++;
    if (!readable) {
      await route.fulfill({ status: 503, json: { code: "storage_unavailable", error: "Metadata persistence timed out." } });
      return;
    }
    const response = await route.fetch(), data = await response.json();
    await route.fulfill({ response, json: { ...data, result: { ...data.result, status: "accepted" } } });
  });
  await page.locator("#message").fill("Keep this command identity while storage recovers");
  await page.locator("#message").press("Enter");
  await expect(page.locator(".local-message-error")).toHaveText("Confirming delivery");
  await expect(page.locator(".local-message-error")).toHaveAttribute("data-state", "confirming");
  await expect(page.locator("#toast")).toBeHidden();
  await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
  await expect(page.locator("#connection-status")).toHaveClass("connection-dot connected");
  await page.screenshot({ path: info.outputPath("delivery-confirming-desktop.png"), fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".local-message-error")).toBeVisible();
  await page.screenshot({ path: info.outputPath("delivery-confirming-mobile.png"), fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".local-message-error")).toBeVisible();
  readable = true;
  await expect(page.locator(".local-message-error")).toHaveCount(0);
  await expect(page.locator("#connection-status")).toHaveClass("connection-dot connected");
  expect(submissions).toBe(1);
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("a lost HTTP response recovers the existing receipt without resending or warning that delivery failed", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await page.evaluate(() => {
    window.__deliveryToasts = [];
    new MutationObserver(() => window.__deliveryToasts.push(document.getElementById("toast").textContent))
      .observe(document.getElementById("toast"), { childList: true, characterData: true, subtree: true });
  });
  let submissions = 0;
  await page.route("**/api/commands", async route => {
    submissions++;
    await route.fetch();
    await route.abort("connectionreset");
  });
  await page.locator("#message").fill("Recover my existing receipt");
  await page.locator("#message").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  await expect(page.locator(".local-message-status, .local-message-error")).toHaveCount(0);
  await expect(page.locator("#toast")).not.toContainText("unreachable");
  await expect(page.locator("#connection-status")).toHaveClass("connection-dot connected");
  expect(await page.evaluate(() => window.__deliveryToasts.some(text => /unreachable|unconfirmed/i.test(text)))).toBe(false);
  expect(submissions).toBe(1);
});

test("Enter sends, Shift+Enter adds a newline, and Send disappears without a draft", async ({ page, request }, info) => {
  await control(request, "reset");
  await login(page);
  const send = page.locator("#send");
  await expect(send).toHaveCount(0);
  await expect(page.locator("#slash-toggle")).toHaveCount(0);
  await expect(page.locator("#message-form")).not.toContainText("/ Commands");
  const input = page.locator("#message");
  await expect(input).toHaveAttribute("placeholder", "Message...");
  await expect(input).toHaveAttribute("enterkeyhint", "send");
  await expect(page.locator("#send-message")).toHaveCount(0);
  await input.fill("First line");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await expect(send).toBeEnabled();
  await input.press("Shift+Enter");
  await input.press("l");
  await expect(input).toHaveValue("First line\nl");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("keyboard-send-composer.png"), animations: "disabled" });
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(send).toHaveCount(0);
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ kind: "prompt", text: "First line\nl", sessionId: PAYMENTS, generation: "generation-1", mode: "immediate" });
});

test("IME confirmation, key code 229 and held Enter never submit a draft", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  const input = page.locator("#message");
  await input.focus();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
  await input.dispatchEvent("keydown", { key: "Enter" });
  await cdp.send("Input.insertText", { text: "中文草稿" });
  await cdp.detach();
  await input.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await input.dispatchEvent("keydown", { key: "Enter", repeat: true });
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await expect(input).toHaveValue("中文草稿");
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
  await page.locator("#model-settings").click();
  await expect(page.locator("#usage-toggle .usage-label")).toHaveText("32%");
  await page.locator("#usage-toggle").click();
  await expect(page.locator("#composer-details .composer-context-size")).toHaveText("100K");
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
  await page.locator("#model-settings").click();
  await expect(page.locator("#usage-toggle")).toHaveText("Usage");
  await page.locator("#usage-toggle").click();
  await expect(page.locator("#composer-details")).not.toContainText("32,000");
  await expect(page.locator("#composer-details")).toContainText("has not been reported");
  await page.keyboard.press("Escape");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await page.locator("#model-settings").click();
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

test("a definitive adapter rejection restores untouched input and Retry resubmits once", async ({ page, request }, info) => {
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
  const retry = page.getByRole("button", { name: "Retry unsent message" });
  await expect(retry).toBeVisible();
  await page.screenshot({ path: info.outputPath("rejected.png"), fullPage: true, animations: "disabled" });
  await retry.click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(2);
  const next = (await control(request, "commands")).commands[1];
  expect(next.id).not.toBe(commands[0].id);
  expect(next).toEqual({ ...commands[0], id: next.id });
  await expect(page.locator("#message")).toHaveValue("");
  await expect(page.locator("#draft-notice")).toBeHidden();
  await expect(retry).toHaveCount(0);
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
    if (mode === "enqueue") await page.locator("#send").click();
    else await page.locator("#message").press("Enter");
    await expect(page.locator("#message")).toHaveValue("");
    await expect(page.locator("#message")).toBeFocused();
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

test("oversized clipboard input stays editable and never sends a truncated prompt", async ({ page, request, context }) => {
  await control(request, "reset");
  await login(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const input = page.locator("#message");
  const draft = "x".repeat(65536) + "Z";
  await page.evaluate(text => navigator.clipboard.writeText(text), draft);
  await input.press("Control+v");
  await expect(input).toHaveValue(draft);
  await expect(page.locator("#input-help")).toContainText("65,536");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await input.press("Enter");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await input.press("Control+Home");
  await input.press("Delete");
  await expect(input).toHaveValue(draft.slice(1));
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await input.press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands[0]?.text).toBe(draft.slice(1));
});

test("unsupported slash commands are never sent as prompts and IME Enter does not submit", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await page.locator("#message").fill("/allow-all");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await expect(page.locator("#send")).toBeDisabled();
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
  await expect(page.locator(".local-message-error")).toHaveText("Confirming delivery");
  await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 180000; });
  await control(request, "command-result", { commandId: commands[0].id, status: "completed", output: "Confirmed late completion." });
  await expect(page.locator("#command-feedback")).toHaveText("Confirmed late completion.");
  await expect(page.locator(".local-message-error")).toHaveCount(0);
  await expect(page.locator("#draft-notice")).toBeHidden();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("a permanently unconfirmed delivery settles to Delivery unconfirmed, stops polling, and can be dismissed", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  let receiptReads = 0;
  await page.route("**/api/commands/*", async route => {
    receiptReads++;
    await route.continue();
  });
  await page.locator("#message").fill("Stuck delivery check");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  await control(request, "command-result", {
    commandId: commands[0].id,
    status: "delivery_unknown",
    error: "Machine disconnected before confirming delivery; no automatic retry",
  });
  const badge = page.locator(".local-message-error");
  await expect(badge).toHaveText("Confirming delivery");
  await expect(badge).toHaveAttribute("data-state", "confirming");
  await expect(badge).toHaveText("Delivery unconfirmed", { timeout: 12000 });
  await expect(badge).toHaveAttribute("data-state", "unconfirmed");
  const readsWhenSettled = receiptReads;
  expect(readsWhenSettled).toBeGreaterThanOrEqual(4);
  await page.waitForTimeout(2500);
  expect(receiptReads).toBe(readsWhenSettled);
  const dismiss = page.locator(".local-message-dismiss");
  await expect(dismiss).toBeVisible();
  const retry = page.getByRole("button", { name: "Retry delivery check" });
  await retry.click();
  await expect.poll(() => receiptReads).toBeGreaterThan(readsWhenSettled);
  await expect(badge).toHaveText("Confirming delivery");
  await expect(badge).toHaveText("Delivery unconfirmed", { timeout: 12000 });
  expect((await control(request, "commands")).commands).toHaveLength(1);
  await dismiss.click();
  await expect(page.locator(`.event.user[data-entry-key="outgoing:${commands[0].id}"]`)).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test.describe("touch input", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("Retry stays beside Dismiss and cannot send to a replacement generation", async ({ page, request }, info) => {
    await control(request, "reset", { deferCommands: true });
    await login(page);
    await page.locator("#message").fill("Only for the original generation");
    await page.locator("#send").tap();
    await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
    const [command] = (await control(request, "commands")).commands;
    await control(request, "command-result", { commandId: command.id, status: "rejected", error: "Not sent" });
    const retry = page.getByRole("button", { name: "Retry unsent message" });
    await expect(retry).toBeVisible();
    const left = await page.locator(".local-message-dismiss").boundingBox(), right = await retry.boundingBox();
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    expect(right.y).toBe(left.y);
    await page.screenshot({ path: info.outputPath("retry-touch.png"), fullPage: true, animations: "disabled" });
    await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
    await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "generation-2");
    await retry.tap();
    await expect(page.locator("#action-error")).toContainText("Nothing was sent");
    expect((await control(request, "commands")).commands).toHaveLength(1);
  });
  test("IME confirmation preserves a near-limit draft and Send uses only the shortened text", async ({ page, request }) => {
    await control(request, "reset");
    await login(page);
    const input = page.locator("#message"), send = page.locator("#send");
    const draft = "草".repeat(65_530);
    await input.fill(draft);
    await expect(input).toHaveCSS("overflow-y", "auto");
    const capped = await input.evaluate(element => element.clientHeight);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
    await input.dispatchEvent("keydown", { key: "Enter" });
    await cdp.send("Input.insertText", { text: "中文" });
    await cdp.detach();
    await expect(input).toHaveValue(`${draft}中文`);
    await expect(page.locator("#character-count")).toHaveText("4 characters left");
    await expect(send).toBeEnabled();
    expect((await control(request, "commands")).commands).toHaveLength(0);

    await input.fill("短草稿");
    await expect(input).toHaveCSS("overflow-y", "hidden");
    expect(await input.evaluate(element => element.clientHeight)).toBeLessThan(capped);
    await expect(page.locator("#character-count")).toBeHidden();
    await send.tap();
    await expect(input).toHaveValue("");
    await expect(send).toHaveCount(0);
    await expect.poll(async () => (await control(request, "commands")).commands).toMatchObject([
      { kind: "prompt", text: "短草稿", sessionId: PAYMENTS },
    ]);
  });

  test("slash completion and queue selection remain usable above the mobile composer", async ({ page, request }, info) => {
    await control(request, "reset");
    await login(page);
    await expect(page.locator("#message")).toHaveAttribute("enterkeyhint", "send");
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
    await expect.poll(async () => (await control(request, "commands")).commands).toMatchObject([
      { kind: "slash", text: "/every 5m check status", sessionId: PAYMENTS },
      { kind: "prompt", text: "Explicit queued input", mode: "enqueue", sessionId: PAYMENTS },
    ]);
  });
});
