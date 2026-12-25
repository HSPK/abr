import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { openMachine, openSidebar } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await expandSessionProjects(page);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) test(`initial and live sync leave the conversation header unchanged at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  let releaseInitial, initialEntered = false, releaseSync, syncEntered = false;
  const initial = new Promise(resolve => { releaseInitial = resolve; }), sync = new Promise(resolve => { releaseSync = resolve; });
  await page.route("**/api/sessions/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes("payments") && url.pathname.endsWith("/bootstrap")) {
      initialEntered = true; await initial;
    }
    if (url.pathname.includes("payments") && url.pathname.endsWith("/sync") && syncEntered) await sync;
    await route.continue();
  });
  try {
    await login(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect.poll(() => initialEntered).toBe(true);
    const indicator = page.locator("#history-syncing");
    const title = page.locator(".conversation-heading h1");
    await expect(page.locator(".conversation-heading :is(#history-syncing, #history-loading, .history-status-slot)")).toHaveCount(0);
    await expect(indicator).toHaveJSProperty("hidden", false);
    await expect(indicator).toHaveAttribute("aria-label", "Syncing messages");
    await expect(indicator).toHaveCSS("clip-path", "inset(50%)");
    await page.screenshot({ path: info.outputPath("initial-sync.png"), animations: "disabled" });
    releaseInitial();
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await expect(indicator).toBeHidden();
    await expect(page.getByRole("status", { name: "Session status", exact: true })).toHaveText("Working");
    await page.locator("#message").fill("Preserved during synchronization");
    const before = await page.locator(".history-panel").boundingBox();
    const titleBefore = await title.boundingBox();
    syncEntered = true;
    await control(request, "events", { id: PAYMENTS, prefix: "Fresh sync result", count: 1 });
    await expect(indicator).toHaveJSProperty("hidden", false);
    expect(await title.boundingBox()).toEqual(titleBefore);
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await expect(page.locator("#message")).toHaveValue("Preserved during synchronization");
    expect(await page.locator(".history-panel").boundingBox()).toEqual(before);
    await openMachine(page, MACHINE);
    await expect(page.locator("#machines-page")).toBeVisible();
    await expect(indicator).toBeHidden();
    await openSidebar(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(indicator).toHaveJSProperty("hidden", false);
    await expect(page.locator("#app")).not.toHaveClass(/sidebar-collapsed/);
    await page.screenshot({ path: info.outputPath("live-sync.png"), animations: "disabled" });
    releaseSync();
    await expect(page.locator("#events")).toContainText("Fresh sync result");
    await expect(indicator).toBeHidden();
  } finally { releaseInitial(); releaseSync(); }
});

test("a previous session's response cannot clear the new session's sync status", async ({ page, request }) => {
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-syncing")).toBeHidden();
  let releaseOld, releaseNew, oldEntered = false, newEntered = false, oldReleased = false;
  const old = new Promise(resolve => { releaseOld = resolve; }), next = new Promise(resolve => { releaseNew = resolve; });
  await page.route("**/api/sessions/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes("payments") && path.endsWith("/sync")) {
      oldEntered = true; await old; await route.continue(); oldReleased = true; return;
    }
    if (path.includes("docs") && path.endsWith("/bootstrap")) { newEntered = true; await next; }
    await route.continue();
  });
  try {
    await control(request, "events", { prefix: "Old session update" });
    await expect.poll(() => oldEntered).toBe(true);
    await expect(page.locator("#history-syncing")).toHaveJSProperty("hidden", false);
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await expect.poll(() => newEntered).toBe(true);
    releaseOld(); await expect.poll(() => oldReleased).toBe(true);
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
    await expect(page.locator("#history-syncing")).toHaveJSProperty("hidden", false);
    releaseNew();
    await expect(page.locator("#events")).toContainText("Documentation build is complete");
    await expect(page.locator("#history-syncing")).toBeHidden();
  } finally { releaseOld(); releaseNew(); }
});

test("a failed message read keeps its sync status active until the retry succeeds", async ({ page, request }) => {
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-syncing")).toBeHidden();
  let release, releaseRetry, entered = false, retryEntered = false, failed = false;
  const pending = new Promise(resolve => { release = resolve; }), retry = new Promise(resolve => { releaseRetry = resolve; });
  await page.route("**/api/sessions/**/sync?*", async route => {
    if (!route.request().url().includes("payments")) return route.continue();
    if (!failed) {
      entered = true; await pending; failed = true;
      await route.fulfill({ status: 503, json: { error: "Synthetic read failure" } });
      return;
    }
    retryEntered = true; await retry; await route.continue();
  });
  try {
    await control(request, "events", { prefix: "Read failure" });
    await expect.poll(() => entered).toBe(true);
    await expect(page.locator("#history-syncing")).toHaveJSProperty("hidden", false);
    release();
    await expect.poll(() => retryEntered).toBe(true);
    await expect(page.locator("#history-syncing")).toHaveJSProperty("hidden", false);
    await expect(page.locator("#events")).toContainText("Retry strategy");
    releaseRetry();
    await expect(page.locator("#events")).toContainText("Read failure");
    await expect(page.locator("#history-syncing")).toBeHidden();
  } finally { release(); releaseRetry(); }
});

test("a transient sync failure keeps the same running row until history recovers", async ({ page, request }) => {
  await login(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const progress = page.locator("#events .running-row");
  await expect(progress).toBeVisible();
  await expect(page.locator("#history-syncing")).toBeHidden();
  const original = await progress.elementHandle();
  const start = await progress.getAttribute("data-started-at");
  let unavailable = true;
  await page.route("**/api/sessions/**/sync?**", route => unavailable
    ? route.fulfill({ status: 409, json: { code: "history_unavailable", error: "Temporary failure" } })
    : route.continue());
  await control(request, "session", { id: PAYMENTS, patch: { title: "Still working" } });
  await expect(progress).toContainText("Reconnecting");
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
  unavailable = false;
  await expect(page.locator("#history-source-notice")).toBeHidden();
  await expect(progress).not.toContainText("Reconnecting");
  await expect(progress).toHaveAttribute("data-started-at", start);
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
});

test("inventory-only updates show pending message sync independently of a delayed inventory", async ({ page, request }) => {
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  const indicator = page.locator("#history-syncing");
  await expect(indicator).toBeHidden();
  const inventory = Promise.withResolvers(), history = Promise.withResolvers();
  const syncPath = `**/api/sessions/${encodeURIComponent(PAYMENTS)}/sync?**`;
  await page.route(url => url.pathname === "/api/sessions", async route => {
    await inventory.promise; await route.continue();
  });
  await page.route(syncPath, async route => {
    await history.promise; await route.continue();
  });
  try {
    await Promise.all([
      page.waitForRequest(item => new URL(item.url()).pathname === "/api/sessions"),
      page.waitForRequest(syncPath),
      control(request, "session", { id: PAYMENTS, patch: { title: "Updated payments title" } }),
    ]);
    await expect(indicator).toHaveJSProperty("hidden", false);
    await expect(page.locator("#events")).toContainText("Retry strategy");
    history.resolve();
    await expect(indicator).toBeHidden();
    await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
    inventory.resolve();
    await expect(page.locator(".conversation-heading h1")).toHaveText("Updated payments title");
    await expect(indicator).toBeHidden();
  } finally { inventory.resolve(); history.resolve(); }
});

test("slow interaction reads do not hold up new messages", async ({ page, request }) => {
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-syncing")).toBeHidden();
  let release, entered = false;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/interactions?**", async route => {
    entered = true; await pending; await route.continue();
  });
  try {
    await control(request, "interactions", { requests: [] });
    await expect.poll(() => entered).toBe(true);
    await expect(page.locator("#history-syncing")).toBeHidden();
    await control(request, "events", { prefix: "Messages bypass the slow interaction read" });
    await expect(page.locator("#events")).toContainText("Messages bypass the slow interaction read", { timeout: 3000 });
    await expect(page.locator("#history-syncing")).toBeHidden();
  } finally { release(); }
});

test("reconnection keeps sync active until missed messages have been fetched", async ({ page, request }) => {
  let transport, allow = true;
  const waiting = [];
  await page.routeWebSocket("**/bridge/browser", socket => {
    transport = socket;
    if (allow) socket.connectToServer(); else waiting.push(socket);
  });
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  const indicator = page.locator("#history-syncing");
  await expect(indicator).toBeHidden();
  await page.locator("#message").fill("Keep this draft through reconnect");
  let release, entered = false;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/sync?**", async route => {
    entered = true; await pending; await route.continue();
  });
  try {
    allow = false;
    transport.close({ code: 1012, reason: "Delayed reconnect fixture" });
    await expect.poll(() => waiting.length).toBeGreaterThan(0);
    await expect(indicator).toHaveJSProperty("hidden", false);
    await control(request, "events", { prefix: "Arrived during disconnect" });
    allow = true;
    for (const socket of waiting) socket.close({ code: 1012, reason: "Reconnect allowed" });
    await expect.poll(() => entered).toBe(true);
    await expect(indicator).toHaveJSProperty("hidden", false);
    await expect(page.locator("#events")).toContainText("Retry strategy");
    release();
    await expect(page.locator("#events")).toContainText("Arrived during disconnect");
    await expect(indicator).toBeHidden();
    await expect(page.locator("#message")).toHaveValue("Keep this draft through reconnect");
  } finally { allow = true; release(); }
});

for (const width of [1440, 390]) test(`an idle reply resumes after receipt publication without pointer or focus activity at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { deferCommands: true });
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-syncing")).toBeHidden();
  await page.locator("#message").fill("Create the worktree once");
  await page.locator("#message").press("Enter");
  let command, receipt = false, entered = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  await expect.poll(async () => {
    const data = await control(request, "commands");
    command = data.commands[0];
    return data.commands.length;
  }).toBe(1);
  await page.evaluate(() => {
    window.__replyWakeups = 0;
    document.addEventListener("pointermove", () => window.__replyWakeups++);
    window.addEventListener("focus", () => window.__replyWakeups++);
  });
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), body = await response.json();
    const native = body.events.events.find(item => item.event.data.content === command.text);
    if (native && !receipt) {
      receipt = true;
      await control(request, "command-result", { commandId: command.id, status: "accepted", messageId: native.event.data.messageId });
    }
    body.events.events = body.events.events.filter(item => !item.event.data.content?.startsWith("Native recorded answer."));
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/sessions/**/events/*", async route => {
    const response = await route.fetch(), body = await response.json();
    if (body.event?.data.content?.startsWith("Native recorded answer.")) { entered = true; await gate; }
    await route.fulfill({ response });
  });
  try {
    await control(request, "reply-recovery");
    await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
    await expect(page.getByRole("status", { name: "Session status", exact: true })).toHaveText("Idle");
    await expect.poll(() => entered).toBe(true);
    await expect(page.locator("#history-syncing")).toHaveJSProperty("hidden", false);
    release();
    await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
    await expect(page.locator("#history-syncing")).toBeHidden();
    expect(await page.evaluate(() => window.__replyWakeups)).toBe(0);
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release(); }
});

test("an idle session indicates a delayed reply body and its automatic retry", async ({ page, request }) => {
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-syncing")).toBeHidden();
  let reads = 0, releaseFirst, releaseRetry;
  const first = new Promise(resolve => { releaseFirst = resolve; }), retry = new Promise(resolve => { releaseRetry = resolve; });
  await page.route("**/api/sessions/**/events/*", async route => {
    const response = await route.fetch(), body = await response.json();
    if (!body.event?.data.content?.startsWith("Native recorded answer.")) return route.fulfill({ response });
    if (++reads === 1) {
      await first;
      await route.fulfill({ status: 504, json: { error: "Delayed native reply", code: "history_unavailable" } });
    } else { await retry; await route.fulfill({ response }); }
  });
  try {
    await control(request, "reply-recovery");
    await expect.poll(() => reads).toBe(1);
    await expect(page.getByRole("status", { name: "Session status", exact: true })).toHaveText("Idle");
    await expect(page.locator("#history-syncing")).toHaveJSProperty("hidden", false);
    releaseFirst();
    await expect(page.locator("#events")).toContainText("Retrying history only");
    await expect(page.locator("#history-syncing")).toHaveJSProperty("hidden", false);
    await expect.poll(() => reads).toBe(2);
    await expect(page.locator("#history-syncing")).toHaveJSProperty("hidden", false);
    releaseRetry();
    await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
    await expect(page.locator("#history-syncing")).toBeHidden();
    expect((await control(request, "commands")).commands).toEqual([]);
  } finally { releaseFirst(); releaseRetry(); }
});

test("a metadata-only reply update recovers without waiting for the prompt's native identity", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await login(page); await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-syncing")).toBeHidden();
  const text = "Keep this input until its exact native identity is known";
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  let command;
  await expect.poll(async () => {
    const data = await control(request, "commands");
    command = data.commands[0];
    return data.commands.length;
  }).toBe(1);
  await control(request, "command-result", { commandId: command.id, status: "accepted" });
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator("#history-syncing")).toBeHidden();
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), body = await response.json();
    body.events.events = [];
    await route.fulfill({ response, json: body });
  });
  await control(request, "reply-recovery");
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator("#history-syncing")).toBeHidden();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});
