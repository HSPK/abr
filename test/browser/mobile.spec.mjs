import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openUserIndex } from "./panels.mjs";

test.use({ isMobile: true, hasTouch: true });

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function login(page, content = "Retry strategy") {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await expect(page.locator("#events")).toContainText(content);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("mobile retains touch navigation, an inset composer and message markers", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  for (const width of [360, 390, 430, 768]) {
    await page.setViewportSize({ width, height: 844 });
    const bounds = await page.evaluate(() => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
      return {
        headerCount: document.querySelectorAll(".topbar").length, headerHeight: rect(".topbar").height, events: rect("#events").height,
        composer: rect(".composer").height, overflow: document.documentElement.scrollWidth > innerWidth,
        controls: ["#session-add", "#sessions-tab", "#machines-tab", "#workspace-menu-toggle", "#interrupt"].map((selector) => ({ width: rect(selector).width, height: rect(selector).height })),
        inputFont: parseFloat(getComputedStyle(document.querySelector("#message")).fontSize),
        inputOutline: getComputedStyle(document.querySelector("#message")).outlineWidth,
      };
    });
    expect(bounds.headerCount).toBe(1);
    expect(bounds.headerHeight).toBeLessThanOrEqual(58);
    expect(bounds.events).toBeGreaterThan(560);
    expect(bounds.composer).toBeLessThanOrEqual(165);
    expect(bounds.overflow).toBe(false);
    expect(bounds.inputFont).toBeGreaterThanOrEqual(16);
    expect(bounds.inputOutline).toBe("0px");
    for (const button of bounds.controls) { expect(button.width).toBeGreaterThanOrEqual(44); expect(button.height).toBeGreaterThanOrEqual(44); }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
  await expect(page.locator("#target-title, #target-status, #event-search")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("mobile-conversation.png") });
  await page.locator("#workspace-menu-toggle").click();
  await expect(page.locator("#settings-page")).toBeVisible();
  await expect(page.locator("#connection-origin")).toContainText("127.0.0.1");
  await expect(page.locator("#connection-latency")).toContainText("WebSocket latency");
  await expect(page.locator("#transport-status")).toHaveText("HTTP · Not encrypted in transit");
  await page.locator("#theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({ path: info.outputPath("mobile-controls-dark.png") });
  await page.getByRole("button", { name: "Close settings" }).click();
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-dialog")).toBeVisible();
  await page.locator("#inspector-close").click();
  await expect(page.locator("#sessions-tab")).toBeFocused();
});

test("mobile message navigation survives toolbar page switches", async ({ page, request }, info) => {
  await control(request, "reset", { navigation: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Turn 3 detail 349");
  await page.locator("#workspace-menu-toggle").click();
  await openUserIndex(page);
  await expect(page.locator("#user-message-rail")).toBeVisible();
  const marker = page.getByRole("button", { name: "Jump to user message: User request 1" });
  await expect(marker).toBeVisible();
  expect(await marker.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: info.outputPath("mobile-user-index.png") });
  await marker.tap();
  await expect(page.locator("#user-message-rail")).not.toHaveClass(/is-open/);
  await expect(page.locator("#user-message-rail")).toBeVisible();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 1");
  await expect(page.locator(".user-anchor-active")).toHaveCSS("margin", "0px");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  const oldCount = await page.locator("#events").getAttribute("data-total-items");
  await page.locator("#machines-tab").click();
  await expect(page.locator("#machines-page")).toBeVisible();
  await expect(page.locator("#sessions-page")).toBeHidden();
  await expect(page.locator("#connect-tab")).toHaveCount(0);
  await page.locator("#sessions-tab").click();
  expect(await page.locator("#events").getAttribute("data-total-items")).toBe(oldCount);
  await expect(page.locator(".user-anchor-active")).toContainText("User request 1");
  await expect(page.locator("#event-search, #search-results")).toHaveCount(0);
});

test("keyboard paging keeps working when focused user markers leave the virtual window", async ({ page, request }, info) => {
  await control(request, "reset", { smoothHistory: 200 });
  await page.setViewportSize({ width: 390, height: 844 });
  let jumpReads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/events") && url.searchParams.get("limit") === "80") jumpReads++;
  });
  await login(page, "End 0199.");
  await expect(page.locator("#user-message-markers")).toHaveAttribute("data-total-items", "200");
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.locator("#message").fill("Keep the selected draft while browsing the index.");
  const historyTop = await page.locator("#events").evaluate((element) => element.scrollTop);
  await page.locator("#workspace-menu-toggle").tap();
  await openUserIndex(page);
  const index = page.locator("#user-message-markers");
  const rail = page.locator("#user-message-rail");
  await expect(rail).toHaveClass(/is-open/);
  await page.keyboard.press("Tab");
  await expect(page.locator(".message-marker:focus")).toHaveCount(1);
  const scrollTop = () => index.evaluate((element) => element.scrollTop);
  for (let count = 0; count < 4; count++) {
    const previous = await scrollTop();
    await page.keyboard.press("PageUp");
    await expect.poll(scrollTop).toBeLessThan(previous);
    await expect.poll(() => rail.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
  await expect(index).toBeFocused();
  await expect(index).toHaveAttribute("tabindex", "-1");
  await expect(index).toHaveCSS("outline-width", "0px");
  expect(await page.locator(".message-marker").count()).toBeLessThanOrEqual(60);
  await page.screenshot({ path: info.outputPath("keyboard-index-paging.png") });
  const previous = await scrollTop();
  await page.keyboard.press("PageDown");
  await expect.poll(scrollTop).toBeGreaterThan(previous);
  await page.keyboard.press("Home");
  await expect.poll(scrollTop).toBeLessThan(1);
  await page.keyboard.press("End");
  await expect.poll(() => index.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThan(1);
  await expect(index).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(rail).not.toHaveClass(/is-open/);
  await expect(page.locator("#workspace-menu-toggle")).toBeFocused();
  await expect(page.locator("#message")).toHaveValue("Keep the selected draft while browsing the index.");
  expect(await page.locator("#events").evaluate((element) => element.scrollTop)).toBe(historyTop);
  expect(jumpReads).toBe(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("mobile composer adapts to keyboard-sized viewports and keeps generation-bound drafts", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.locator("#message").fill("A multiline instruction\nthat must remain bound\nto this session.");
  await page.setViewportSize({ width: 390, height: 400 });
  await expect.poll(() => page.locator("#message-form").evaluate((element) => element.getBoundingClientRect().bottom), { timeout: 1000 }).toBeLessThanOrEqual(400);
  const metrics = await page.evaluate(() => ({
    sendBottom: document.querySelector("#message-form").getBoundingClientRect().bottom,
    height: innerHeight,
    timelineHeight: document.querySelector("#events").clientHeight,
    pageHeight: document.body.getBoundingClientRect().height,
  }));
  expect(metrics.sendBottom).toBeLessThanOrEqual(metrics.height);
  expect(metrics.timelineHeight).toBeGreaterThan(170);
  expect(metrics.pageHeight).toBeLessThanOrEqual(metrics.height);
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#workspace")).toHaveAttribute("inert", "");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("");
  await page.locator("#sessions-tab").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("A multiline instruction\nthat must remain bound\nto this session.");
  await expect(page.locator("#workspace")).not.toHaveAttribute("inert", "");
});

test("websocket changes trigger sync immediately, and idle browsers do not poll", async ({ page, request }) => {
  const changes = [];
  page.on("websocket", (socket) => socket.on("framereceived", (frame) => {
    const value = JSON.parse(String(frame.payload));
    if (value.type === "changed") changes.push(value);
  }));
  await login(page);
  const reads = [];
  page.on("request", (request) => { if (request.method() === "GET" && /\/api\/sessions/.test(request.url())) reads.push(request.url()); });
  await page.waitForTimeout(300);
  const settled = reads.length;
  await page.waitForTimeout(2200);
  expect(reads.length).toBe(settled);
  const started = Date.now();
  await control(request, "events", { type: "assistant.message", prefix: "Pushed without polling" });
  await expect(page.locator("#events")).toContainText("Pushed without polling", { timeout: 1500 });
  expect(Date.now() - started).toBeLessThan(1500);
  expect(changes.some((frame) => frame.events)).toBe(true);
  const count = reads.length;
  await control(request, "events", { id: DOCS, type: "assistant.message", prefix: "Unrelated session output" });
  await page.waitForTimeout(400);
  expect(reads.length).toBe(count);
});

test("websocket reconnect catches missed events without losing the reading context or draft", async ({ page, request }) => {
  let transport;
  await page.routeWebSocket("**/bridge/browser", (socket) => {
    transport = socket;
    socket.connectToServer();
  });
  await login(page);
  await page.locator("#message").fill("Keep this draft");
  transport.close({ code: 1012, reason: "Fixture restart" });
  await control(request, "events", { type: "user.message", prefix: "Received during reconnect" });
  await expect(page.locator("#events")).toContainText("Received during reconnect");
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("notifications during an in-flight catchup cannot leave the browser behind", async ({ page, request }) => {
  await login(page);
  let delayed = false, started = false;
  await page.route("**/sync?**", async (route) => {
    if (delayed) { await route.continue(); return; }
    delayed = true;
    const response = await route.fetch();
    started = true;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({ response });
  });
  await control(request, "events", { prefix: "First push" });
  await expect.poll(() => started).toBe(true);
  await control(request, "events", { prefix: "Second push during catchup" });
  await expect(page.locator("#events")).toContainText("First push");
  await expect(page.locator("#events")).toContainText("Second push during catchup");
  expect(await page.locator("#events [data-entry-key]").evaluateAll((nodes) => new Set(nodes.map((node) => node.dataset.entryKey)).size)).toBe(await page.locator("#events [data-entry-key]").count());
});
