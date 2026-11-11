import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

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
async function select(page, id) {
  const card = page.locator(`.session-card[data-session-id="${id}"]`);
  if (!await card.isVisible() || await card.evaluate(element => Boolean(element.closest("[inert]")))) await page.locator("#sessions-tab").click();
  await card.click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("foreground idle removes the message running mark without finishing background tasks", async ({ page, request }) => {
  await login(page);
  await expect(page.getByRole("img", { name: "Copilot is working" })).toHaveCount(1);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(page.locator(".conversation-status [role=status]")).toHaveText("Idle");
  await expect(page.getByRole("img", { name: "Copilot is working" })).toHaveCount(0);
  await page.getByRole("button", { name: "Session tools", exact: true }).click();
  await page.getByRole("button", { name: "Choose session panel" }).click();
  await page.getByRole("menuitem", { name: "Tasks", exact: true }).click();
  await expect(page.locator("#session-tools-panel")).toContainText("Build frontend");
  await expect(page.locator('#session-tools-panel [data-tool-status="running"]')).not.toHaveCount(0);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
  await expect(page.locator(".conversation-status [role=status]")).toHaveText("Working");
  await expect(page.getByRole("img", { name: "Copilot is working" })).toHaveCount(1);
});

test("switching restores cached messages immediately and validates rewritten history", async ({ page, request }) => {
  await login(page);
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("Documentation build");
  let release, blocked = false;
  await page.route("**/api/sessions/**/sync?**", async route => {
    if (blocked || !route.request().url().includes("payments")) return route.continue();
    blocked = true;
    await new Promise(resolve => { release = resolve; });
    await route.continue();
  });
  try {
    await control(request, "native-history", { id: PAYMENTS, replace: true, notify: false });
    await select(page, PAYMENTS);
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "restored");
    release(); release = undefined;
    await expect(page.locator("#events")).toContainText("Reply from rewritten native history");
    await expect(page.locator("#events")).not.toContainText("Retry strategy");
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
  } finally { release?.(); }
});

test("a prompt appears before HTTP completes, stays pending and merges only its native identity", async ({ page, request }, info) => {
  await login(page);
  let release;
  await page.route("**/api/commands", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await new Promise(resolve => { release = resolve; });
    await route.continue();
  });
  try {
    await page.locator("#message").fill("Render immediately while running");
    await page.locator("#message").press("Enter");
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator("#events")).toContainText("Render immediately while running");
    await expect(page.locator(".local-message-status")).toHaveText("Pending");
    await expect(page.locator(".running-mark")).toHaveCount(0);
    await expect(page.locator("#message")).toHaveValue("");
    await page.screenshot({ path: info.outputPath("pending-message.png"), animations: "disabled" });
    release(); release = undefined;
    let command;
    await expect.poll(async () => { const data = await control(request, "commands"); command = data.commands[0]; return data.commands.length; }).toBe(1);
    await control(request, "events", { type: "user.message", data: { content: command.text, messageId: `native-${command.id}` } });
    await expect(page.locator(".local-message-status")).toHaveCount(0);
    await expect(page.locator(".event.user").filter({ hasText: command.text })).toHaveCount(1);
    await expect(page.locator("#history-loading")).toBeHidden();
  } finally { release?.(); }
});

test("accepted prompts do not create a second echo or put new activity under an old reply", async ({ page, request }, info) => {
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await login(page);
  const text = "One new user message, not two";
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  let command;
  await expect.poll(async () => { const data = await control(request, "commands"); command = data.commands[0]; return data.commands.length; }).toBe(1);
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator("#events")).not.toContainText("Accepted");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
  await expect(page.locator("#interrupt")).toBeVisible();
  await expect(page.locator(".running-mark")).toHaveCount(0);
  await control(request, "events", { type: "user.message", data: { content: text, messageId: `native-${command.id}` } });
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
  await expect(page.locator(".running-mark")).toHaveCount(0);
  await control(request, "events", { type: "assistant.message", data: { content: "This is the new reply.", phase: "commentary" } });
  await expect(page.locator(".event.assistant").filter({ hasText: "This is the new reply." }).locator(".running-mark")).toHaveCount(1);
  await expect(page.locator(".event.assistant").filter({ hasText: "Retry strategy" }).locator(".running-mark")).toHaveCount(0);
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("one-message-current-turn.png"), animations: "disabled" });
});

test("project order stays alphabetical when session activity and drafts change", async ({ page, request }) => {
  await login(page);
  const names = page.locator(".project-name");
  await expect(names).toHaveText(["archive", "docs", "payments-api"]);
  await control(request, "session", { id: DOCS, patch: { activity: "waiting_input" } });
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"] .session-indicator`)).toHaveAttribute("data-state", "attention");
  await expect(names).toHaveText(["archive", "docs", "payments-api"]);
  await page.locator("#message").fill("Keep a draft.");
  await expect(names).toHaveText(["archive", "docs", "payments-api"]);
});

for (const width of [1440, 390]) test(`sessions within a project keep ID order through live updates at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "session", { id: DOCS, patch: { cwd: "/workspace/services/payments-api" } });
  await login(page);
  const cards = page.locator('.project-group[data-project="/workspace/services/payments-api"] .session-card');
  const order = () => cards.evaluateAll(elements => elements.map(element => element.dataset.sessionId));
  await expect.poll(order).toEqual([DOCS, PAYMENTS]);
  await page.locator("#message").fill("Keep my selected session draft");
  await control(request, "session", { id: DOCS, patch: { title: "ZZZ docs", connected: false, activity: "unknown" } });
  await control(request, "session", { id: PAYMENTS, patch: { title: "AAA payments", activity: "waiting_input" } });
  await expect(page.locator(".conversation-heading h1")).toHaveText("AAA payments");
  await expect.poll(order).toEqual([DOCS, PAYMENTS]);
  await expect(page.locator("#message")).toHaveValue("Keep my selected session draft");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("aria-pressed", "true");
  if (width < 600) await page.locator("#sessions-tab").click();
  await expect(cards.first()).toBeVisible();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  await page.screenshot({ path: info.outputPath("stable-session-id-order.png"), animations: "disabled" });
});

test("hydrated native message identity also reconciles a pending row when its compact record omitted the ID", async ({ page, request }) => {
  const text = "Identity comes from the hydrated native record";
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), body = await response.json();
    for (const item of body.events?.events ?? []) {
      if (item.event.type === "user.message" && item.event.data.content === text) {
        delete item.event.data.messageId;
        item.event.data.content = text.slice(0, 12);
        item.event.data.contentTruncated = true;
        item.event.data.fullContentLength = text.length;
      }
    }
    await route.fulfill({ response, json: body });
  });
  await login(page);
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  let command;
  await expect.poll(async () => { const data = await control(request, "commands"); command = data.commands[0]; return data.commands.length; }).toBe(1);
  await expect(page.locator(".local-message-status")).toHaveText("Sent");
  await control(request, "events", { type: "user.message", data: { content: text, messageId: `native-${command.id}` } });
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
});

for (const width of [1440, 390]) test(`cached reading anchors survive session switches at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { smoothHistory: 100 });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Response 0099");
  await page.evaluate(() => document.fonts.ready);
  await page.locator("#events").evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    element.scrollTop = element.scrollHeight * .4;
  });
  await expect(page.locator("#events")).not.toContainText("Response 0099");
  const anchor = await page.locator("#events").evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const entry = [...element.querySelectorAll(".event[data-sequence]")].find(node => node.getBoundingClientRect().bottom > top + 2);
    return { sequence: entry.dataset.sequence, offset: entry.getBoundingClientRect().top - top };
  });
  await select(page, DOCS);
  await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator("#history-empty")).toHaveText("");
  await select(page, PAYMENTS);
  const restored = page.locator(`.event[data-sequence="${anchor.sequence}"]`);
  await expect(restored).toBeVisible();
  await expect.poll(async () => restored.evaluate((element, offset) =>
    Math.abs(element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top - offset), anchor.offset)).toBeLessThan(2);
});

test("cached windows and pending prompts are private to the signed-in tab", async ({ page, request }) => {
  await login(page);
  await page.locator("#message").fill("Private pending text");
  await page.locator("#message").press("Enter");
  await expect(page.locator(".local-message-status")).toBeVisible();
  await select(page, DOCS);
  await expect(page.locator("#events")).not.toContainText("Private pending text");
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  await expect(page.locator("#events")).not.toContainText("Private pending text");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await select(page, PAYMENTS);
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#events")).not.toContainText("Private pending text");
});

for (const width of [1440, 390]) test(`tabs, hover bounds and model effort layout at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "session", { id: PAYMENTS, patch: { reasoningEffort: "high", models: [
    { id: "gpt-fixture", name: "Fixture model with reasoning", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "other", name: "Other model", supportedReasoningEfforts: ["low", "high"] },
  ], usage: { context: { currentTokens: 20000, tokenLimit: 100000, reportedAt: new Date().toISOString() } } } });
  await login(page);
  await page.locator(".tool-badge").click();
  await expect(page.getByRole("tab", { name: "Details", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".tool-overview")).toContainText("tool-1");
  await expect(page.locator('[data-tool-field="output"]')).toBeHidden();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('[data-tool-field="arguments"]')).toContainText("npm test");
  await expect(page.locator('[data-tool-field="output"]')).toBeVisible();
  await page.screenshot({ path: info.outputPath("tool-arguments.png"), animations: "disabled" });
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).press("ArrowLeft");
  await expect(page.locator('[data-tool-field="output"]')).toBeHidden();
  await page.locator("#tool-dialog-close").click();
  await page.locator("#model-settings").hover();
  expect(await page.locator("#model-settings").evaluate(element => {
    const box = element.getBoundingClientRect(), text = element.querySelector("#composer-model").getBoundingClientRect();
    return box.left + 8 <= text.left && box.right >= text.right + 8 && parseFloat(getComputedStyle(element).transitionDuration) > 0;
  })).toBe(true);
  await page.locator("#model-settings").click();
  await expect(page.locator(".composer-popover")).toHaveCSS("opacity", "1");
  const tip = await page.locator(".composer-popover").boundingBox(), button = await page.locator("#model-settings").boundingBox();
  expect(button.y - tip.y - tip.height).toBeGreaterThanOrEqual(0);
  expect(button.y - tip.y - tip.height).toBeLessThanOrEqual(32);
  const models = await page.locator(".model-options").boundingBox(), efforts = await page.locator(".reasoning-options").boundingBox();
  expect(efforts.x).toBeGreaterThan(models.x + models.width);
  await expect(page.getByRole("button", { name: "Use model", exact: true })).toBeInViewport({ ratio: 1 });
  expect(await page.getByRole("button", { name: "Use model", exact: true }).evaluate(element => {
    const box = element.getBoundingClientRect(), panel = element.closest(".composer-popover").getBoundingClientRect();
    return box.bottom <= panel.bottom;
  })).toBe(true);
  await page.screenshot({ path: info.outputPath("model-effort.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await page.locator("#usage-toggle").click();
  await expect(page.locator(".composer-popover")).not.toContainText("Latest reported values");
  await page.screenshot({ path: info.outputPath("context.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(page.locator("#interrupt")).toBeVisible();
  expect(await page.locator("#interrupt").evaluate(element => getComputedStyle(element).color === getComputedStyle(element).borderTopColor)).toBe(true);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(page.locator("#interrupt")).toBeHidden();
});
