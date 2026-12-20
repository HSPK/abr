import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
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
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
async function send(page, request, text) {
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  let command;
  await expect.poll(async () => {
    const data = await control(request, "commands");
    command = data.commands[0];
    return data.commands.length;
  }).toBe(1);
  await expect(page.locator(".local-message-status")).toHaveText("Pending");
  await page.evaluate(text => {
    window.__userCounts = [];
    window.__sentCounts = [1];
    const events = document.getElementById("events");
    new MutationObserver(() => {
      const users = [...events.querySelectorAll(".event.user")];
      window.__userCounts.push(users.length);
      window.__sentCounts.push(users.filter(element => element.textContent.includes(text)).length);
    })
      .observe(events, { childList: true, subtree: true, characterData: true, attributes: true });
  }, text);
  return command;
}
async function assertSingle(page, text) {
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
  expect(await page.evaluate(() => Math.max(0, ...window.__userCounts))).toBeLessThanOrEqual(2);
  expect(await page.evaluate(() => window.__sentCounts.every(count => count === 1))).toBe(true);
}
async function assertUnmatched(page, command, unconfirmed = false) {
  const message = page.locator(`.event.user[data-entry-key="outgoing:${command.id}"]`);
  await expect(message).toHaveAttribute("data-user-message", "true");
  await expect(message.locator(".event-content")).toHaveText(command.text);
  await expect(message.locator(".local-message-status")).toHaveCount(0);
  await expect(message.locator(".local-message-error")).toHaveCount(unconfirmed ? 1 : 0);
  if (unconfirmed) await expect(message.locator(".local-message-error")).toHaveText("Confirming delivery");
  await expect(message.locator("details,summary,.agent-label")).toHaveCount(0);
  await expect(page.locator(".local-receipt")).toHaveCount(0);
  await expect(page.locator("#events")).not.toContainText("Native message identity unavailable");
  await expect(page.locator("#events")).not.toContainText("Check Copilot before retrying");
  await expect(page.locator("#events")).not.toContainText("Submitted input");
}
test.beforeEach(async ({ request }) => { await control(request, "reset", { deferCommands: true }); });

for (const width of [1440, 390]) test(`queueing a prompt keeps the current reply running at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const progress = page.locator("#events .event.assistant .running-row");
  await expect(progress).toBeVisible();
  const startedAt = await progress.getAttribute("data-started-at");
  await page.getByRole("button", { name: "Queue next prompt", exact: true }).click();
  const text = "Handle this after the current turn";
  const command = await send(page, request, text);
  const pending = page.locator(".event.user").filter({ hasText: text }).getByRole("status");
  await expect(progress).toHaveAttribute("data-started-at", startedAt);
  const receipt = page.waitForResponse(async response => response.url().endsWith(`/api/commands/${command.id}`) &&
    response.ok() && (await response.json()).result.status === "accepted");
  await control(request, "command-result", { commandId: command.id, status: "accepted", mode: "enqueue", messageId: "queued-native" });
  await receipt;
  await control(request, "events", { type: "assistant.message", data: { content: "Still on the original turn" } });
  await expect(page.locator(".event.assistant").filter({ hasText: "Still on the original turn" }).locator(".running-row")).toHaveAttribute("data-started-at", startedAt);
  await expect(pending).toHaveText("Pending");
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "queued-native" } });
  await assertSingle(page, text);
  await expect(pending).toHaveCount(0);
  await expect(progress).toHaveCount(0);
});

for (const width of [1440, 390, 320]) test(`delivery labels stay beside the timestamp without changing message height at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await control(request, "session", { id: PAYMENTS, patch: { user: { login: "fixture-user", displayName: "A deliberately long sender name for a narrow screen" } } });
  await login(page);
  await page.evaluate(() => document.fonts.ready);
  const previousRun = page.locator("#events .event.assistant .running-row");
  await expect(previousRun).toBeVisible();
  let release, entered = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/commands", async route => {
    if (route.request().method() === "POST") { entered = true; await gate; }
    await route.continue();
  });
  const text = "Keep the message layout steady.\nThe status belongs beside its timestamp.";
  const message = page.locator(".event.user").filter({ hasText: text });
  const status = message.locator(".sender-line time + .local-message-status");
  const geometry = () => message.evaluate(element => {
    const row = element.getBoundingClientRect();
    return { height: row.height, header: element.querySelector(".event-header").getBoundingClientRect().height,
      content: element.querySelector(".event-content").getBoundingClientRect().top - row.top };
  });
  const besideTime = async () => {
    const position = await status.evaluate(element => {
      const state = element.getBoundingClientRect(), time = element.previousElementSibling.getBoundingClientRect();
      return { right: state.left - time.right, top: state.top - time.top, viewportRight: state.right };
    });
    expect(position.right).toBeGreaterThan(0);
    expect(position.top).toBe(0);
    expect(position.viewportRight).toBeLessThan(width);
  };
  try {
    await page.locator("#message").fill(text);
    await page.locator("#message").press("Enter");
    await expect.poll(() => entered).toBe(true);
    await expect(status).toHaveText("Sending");
    await besideTime();
    const initial = await geometry();
    release();
    await expect(status).toHaveText("Pending");
    await expect(previousRun).toHaveCount(0);
    await besideTime();
    expect(await geometry()).toEqual(initial);
    await page.screenshot({ path: info.outputPath("inline-pending-status.png"), animations: "disabled" });
    const { commands } = await control(request, "commands");
    expect(commands).toHaveLength(1);
    await control(request, "command-result", { commandId: commands[0].id, status: "delivery_unknown", error: "Receipt pending" });
    const unconfirmed = message.locator(".sender-line time + .local-message-error");
    await expect(unconfirmed).toHaveText("Confirming delivery");
    await expect(unconfirmed.locator(".visually-hidden, .ui-icon")).toHaveCount(0);
    const position = await unconfirmed.evaluate(element => {
      const bounds = element.getBoundingClientRect(), time = element.previousElementSibling.getBoundingClientRect();
      return { top: bounds.top - time.top, right: bounds.right, width: bounds.width };
    });
    expect(position.top).toBe(0);
    expect(position.right).toBeLessThan(width);
    expect(position.width).toBeGreaterThan(60);
    expect(await geometry()).toEqual(initial);
    await page.screenshot({ path: info.outputPath("inline-unconfirmed-status.png"), animations: "disabled" });
    await control(request, "command-result", { commandId: commands[0].id, status: "accepted", messageId: "inline-native" });
    await expect(message.locator(".local-message-error")).toHaveCount(0);
    await expect(message.locator(".local-message-status")).toHaveCount(0);
    await expect(message).toHaveAttribute("data-entry-key", `outgoing:${commands[0].id}`);
    expect(await geometry()).toEqual(initial);
    await control(request, "events", { type: "user.message", data: { content: text, messageId: "inline-native" } });
    await expect(page.locator(`.event.user[data-entry-key="outgoing:${commands[0].id}"]`)).toHaveCount(0);
    await expect(message).toHaveCount(1);
    await expect(message).not.toHaveAttribute("data-entry-key", `outgoing:${commands[0].id}`);
    await expect(message.locator(".local-message-status")).toHaveCount(0);
    expect(await geometry()).toEqual(initial);
  } finally { release(); }
});

for (const activity of ["running", "idle"]) for (const status of ["accepted", "completed"]) test(`${status} without an SDK message ID keeps a ${activity} session's user message without a delivery label`, async ({ page, request }, info) => {
  await control(request, "session", { id: PAYMENTS, patch: { activity } });
  await login(page);
  const text = `Keep the ${status} input until native history arrives`;
  const command = await send(page, request, text);
  const receipt = page.waitForResponse(async response => response.url().endsWith(`/api/commands/${command.id}`) &&
    response.status() === 200 && (await response.json()).result.status === status);
  await control(request, "command-result", { commandId: command.id, status });
  await receipt;
  await control(request, "events", { data: { content: "The running assistant continues before consuming input." } });
  await expect(page.locator("#events")).toContainText("The running assistant continues before consuming input.");
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#events")).not.toContainText(text);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(page.locator(".conversation-heading")).toContainText("Idle");
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  const message = page.locator(`.event.user[data-entry-key="outgoing:${command.id}"]`);
  await message.evaluate(element => element.dataset.preserved = "true");
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "native-without-receipt-identity" } });
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(2);
  await assertUnmatched(page, command);
  await expect(message).toHaveAttribute("data-preserved", "true");
  await page.screenshot({ path: info.outputPath("sent-user-message.png"), fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 900 });
  await assertUnmatched(page, command);
  await page.screenshot({ path: info.outputPath("sent-user-message-mobile.png"), fullPage: true, animations: "disabled" });
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("a native message arriving before SDK admission never produces a second bubble", async ({ page, request }, info) => {
  await login(page);
  const text = "Native first, receipt later";
  const command = await send(page, request, text);
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "native-first" } });
  await expect(page.locator(".overview-marker")).toHaveCount(2);
  await expect(page.locator(".local-message-status")).toHaveText("Pending");
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("waiting-for-identity.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: info.outputPath("waiting-for-identity-mobile.png"), animations: "disabled" });
  await control(request, "command-result", { commandId: command.id, status: "accepted", messageId: "native-first" });
  await assertSingle(page, text);
  await page.screenshot({ path: info.outputPath("reconciled-mobile.png"), animations: "disabled" });
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("history and a delayed HTTP receipt publish atomically", async ({ page, request }, info) => {
  await login(page);
  const text = "No intermediate duplicate frame";
  const command = await send(page, request, text);
  let nativeRead = false, release;
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), data = await response.json();
    if (!nativeRead && data.events?.events.some(item => item.event.data.messageId === "atomic-native")) {
      nativeRead = true;
      await control(request, "command-result", { commandId: command.id, status: "accepted", messageId: "atomic-native" });
    }
    await route.fulfill({ response });
  });
  await page.route(`**/api/commands/${command.id}`, async route => {
    const response = await route.fetch(), data = await response.json();
    if (data.result.status === "accepted") await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await control(request, "events", { type: "user.message", data: { content: text, messageId: "atomic-native" } });
    await expect.poll(() => Boolean(nativeRead && release)).toBe(true);
    await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
    await page.screenshot({ path: info.outputPath("receipt-held.png"), animations: "disabled" });
    release(); release = undefined;
    await assertSingle(page, text);
  } finally { release?.(); }
});

test("missing compact identity is hydrated before publishing rather than flashing two messages", async ({ page, request }) => {
  await login(page);
  const text = "Full native identity arrives later";
  const command = await send(page, request, text);
  await control(request, "command-result", { commandId: command.id, status: "accepted", messageId: "hydrated-native" });
  let release;
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), data = await response.json();
    for (const item of data.events?.events ?? []) if (item.event.data.messageId === "hydrated-native") {
      delete item.event.data.messageId;
      item.event.data.content = text.slice(0, 10);
      item.event.data.contentTruncated = true;
      item.event.data.fullContentLength = text.length;
    }
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/sessions/**/events/*", async route => {
    const response = await route.fetch(), data = await response.json();
    if (data.event?.data.messageId === "hydrated-native") await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await control(request, "events", { type: "user.message", data: { content: text, messageId: "hydrated-native" } });
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator(".event.user")).toHaveCount(2);
    release(); release = undefined;
    await assertSingle(page, text);
  } finally { release?.(); }
});

test("uncertain delivery releases native history while preserving a plainly annotated user message", async ({ page, request }) => {
  await login(page);
  const text = "Unconfirmed send";
  const command = await send(page, request, text);
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "uncertain-native" } });
  await expect(page.locator(".overview-marker")).toHaveCount(2);
  await control(request, "command-result", { commandId: command.id, status: "delivery_unknown", error: "Receipt could not be confirmed." });
  await assertUnmatched(page, command, true);
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(2);
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("another identical prompt appears immediately while the first native identity is unresolved", async ({ page, request }) => {
  await login(page);
  const text = "Repeat intentionally";
  const first = await send(page, request, text);
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "repeat-one" } });
  await expect(page.locator(".overview-marker")).toHaveCount(2);
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  await expect(page.locator(".local-message-status")).toHaveCount(2);
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(2);
  let second;
  await expect.poll(async () => {
    const data = await control(request, "commands");
    second = data.commands[1];
    return data.commands.length;
  }).toBe(2);
  await control(request, "command-result", { commandId: first.id, status: "accepted", messageId: "repeat-one" });
  await control(request, "command-result", { commandId: second.id, status: "accepted", messageId: "repeat-two" });
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "repeat-two" } });
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(2);
  expect(await page.evaluate(() => Math.max(0, ...window.__userCounts))).toBeLessThanOrEqual(3);
});

for (const failed of [false, true]) test(`unavailable history identity does not mislabel an admitted user message, read failure=${failed}`, async ({ page, request }) => {
  await login(page);
  const text = "Identity cannot be established";
  const command = await send(page, request, text);
  if (failed) await page.route("**/api/sessions/**/events/*", route => route.fulfill({
    status: 503, contentType: "application/json", body: JSON.stringify({ error: "Fixture message read unavailable" }),
  }));
  await control(request, "command-result", { commandId: command.id, status: "accepted", messageId: "unavailable-identity" });
  await control(request, "events", { type: "user.message", data: { content: text } });
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(2);
  await assertUnmatched(page, command);
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

for (const action of ["select", "signout"]) test(`a late receipt cannot repaint a cleared timeline after ${action}`, async ({ page, request }) => {
  await login(page);
  const text = "Old selection only";
  const command = await send(page, request, text);
  let release, nativeRead = false;
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), data = await response.json();
    if (!nativeRead && data.events?.events.some(item => item.event.data.messageId === "old-selection")) {
      nativeRead = true;
      await control(request, "command-result", { commandId: command.id, status: "accepted", messageId: "old-selection" });
    }
    await route.fulfill({ response });
  });
  await page.route(`**/api/commands/${command.id}`, async route => {
    const response = await route.fetch(), data = await response.json();
    if (data.result.status === "accepted") await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await control(request, "events", { type: "user.message", data: { content: text, messageId: "old-selection" } });
    await expect.poll(() => Boolean(nativeRead && release)).toBe(true);
    if (action === "select") await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    else {
      await page.locator("#workspace-menu-toggle").click();
      await page.locator("#disconnect").click();
      await expect(page.locator("#token")).toBeVisible();
    }
    await expect(page.locator("#events")).not.toContainText(text);
  } finally {
    release?.();
    await page.unrouteAll({ behavior: "wait" });
  }
  if (action === "select") await expect(page.locator("#events")).toContainText("Documentation build");
  else await expect(page.locator("#token")).toBeVisible();
  await expect(page.locator("#events")).not.toContainText(text);
});
