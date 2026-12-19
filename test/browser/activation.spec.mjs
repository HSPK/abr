import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

async function openConversation(page, request, options = {}) {
  await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { denseTools: 2000, ...options } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("A draft that must not move the conversation.\nLine two\nLine three\nLine four\nLine five\nLine six");
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.locator("#events").focus();
  await page.keyboard.press("End");
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await expect.poll(() => page.locator("#events").evaluate((element) =>
    Math.abs(element.scrollTop))).toBeLessThan(40);
  await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
}

test("returning to a visible page does not reconnect a healthy socket or reflow the transcript", async ({ page, request }, info) => {
  let sockets = 0, release;
  page.on("websocket", () => sockets++);
  await openConversation(page, request);
  const beforeSockets = sockets;
  await page.route("**/api/sessions", async (route) => {
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    const frames = await page.evaluate(async () => {
      const measure = () => {
        const events = document.querySelector("#events"), composer = document.querySelector("#message-form");
        return { top: events.getBoundingClientRect().top, height: events.clientHeight, composerTop: composer.getBoundingClientRect().top };
      };
      const before = measure();
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      delete document.visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      const samples = [measure()];
      for (let index = 0; index < 6; index++) { await new Promise(requestAnimationFrame); samples.push(measure()); }
      return { before, samples };
    });
    await info.attach("activation-geometry", { body: JSON.stringify(frames), contentType: "application/json" });
    expect(frames.samples).toEqual(frames.samples.map(() => frames.before));
    expect(sockets).toBe(beforeSockets);
    await expect(page.locator("#connection-notice")).toBeHidden();
  } finally { release?.(); }
});

test("returning from another app keeps the running row while the socket is checked", async ({ page, request }) => {
  let hold = false;
  const pending = [];
  await page.routeWebSocket("**/bridge/browser", socket => {
    socket.connectToServer().onMessage(message => {
      if (hold) pending.push(() => socket.send(message));
      else socket.send(message);
    });
  });
  await openConversation(page, request, { denseTools: 0 });
  const progress = page.locator("#events .running-row");
  await expect(progress).toBeVisible();
  const original = await progress.elementHandle();
  hold = true;
  try {
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      delete document.visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    await expect(page.locator("#connection-status")).toHaveAccessibleName("Checking server connection");
    await expect(page.locator("#interrupt")).toBeDisabled();
    expect(await original.evaluate(el => el.isConnected && el.getClientRects().length > 0)).toBe(true);
  } finally { hold = false; for (const deliver of pending) deliver(); }
  await expect(page.locator("#interrupt")).toBeEnabled();
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(progress).toHaveCount(0);
});

test("remeasuring an unchanged multiline composer cannot clamp the transcript scroll position", async ({ page, request }, info) => {
  await openConversation(page, request, { denseTools: 0, history: 100 });
  await expect.poll(() => page.locator("#events").evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
  const samples = await page.evaluate(async () => {
    const samples = [];
    for (let iteration = 0; iteration < 3; iteration++) {
      const events = document.querySelector("#events"), input = document.querySelector("#message");
      const before = { top: events.scrollTop, height: input.getBoundingClientRect().height };
      const historyBefore = { oldest: events.dataset.oldestSequence, count: events.dataset.bufferedEvents };
      window.dispatchEvent(new Event("resize"));
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      samples.push({ before, after: { top: events.scrollTop, height: input.getBoundingClientRect().height },
        historyBefore, historyAfter: { oldest: events.dataset.oldestSequence, count: events.dataset.bufferedEvents } });
    }
    return samples;
  });
  await info.attach("composer-measurement", { body: JSON.stringify(samples), contentType: "application/json" });
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples) expect(sample.after, JSON.stringify(sample)).toEqual(sample.before);
});

test("hidden conversations keep syncing without rendering and restore their anchor after a resize", async ({ page, request }) => {
  await openConversation(page, request);
  await page.locator("#events").hover();
  await page.mouse.wheel(0, -600);
  await page.waitForTimeout(100);
  const saved = await page.locator("#events").evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const item = [...element.querySelectorAll("[data-entry-key]")].find((item) => item.getBoundingClientRect().bottom > top + 1);
    const saved = { key: item.dataset.entryKey, offset: item.getBoundingClientRect().top - top, count: element.dataset.totalItems, cursor: Number(element.dataset.syncedThrough || 0) };
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    return saved;
  });

  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await request.post(`${CONTROL_URL}/events`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { prefix: "Live while the browser is hidden" } });
  await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-synced-through"))).toBeGreaterThan(saved.cursor);
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", saved.count);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  const key = await page.evaluate((value) => CSS.escape(value), saved.key);
  const target = page.locator(`[data-entry-key="${key}"]`);
  await expect(target).toBeVisible();
  const offset = await target.evaluate((element) => element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
  expect(Math.abs(offset - saved.offset)).toBeLessThan(2);
  await expect(page.locator("#message")).toHaveValue("A draft that must not move the conversation.\nLine two\nLine three\nLine four\nLine five\nLine six");
  await expect(page.locator("#events")).not.toContainText("Live while the browser is hidden");
  await page.locator("#events").focus();
  await page.keyboard.press("End");
  await expect(page.locator("#events")).toContainText("Live while the browser is hidden");
});

test("connection recovery uses the status dot without consuming conversation layout space", async ({ page, request }) => {
  await openConversation(page, request);
  const geometry = () => page.locator("#events").evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top, height: rect.height, width: rect.width };
  });
  const before = await geometry();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.locator("#connection-notice")).toHaveCount(0);
  await expect(page.locator("#connection-status")).toHaveClass(/reconnecting/);
  expect(await geometry()).toEqual(before);
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
});

test("real composer size changes preserve a reader's anchor without changing its follow intent", async ({ page, request }) => {
  await openConversation(page, request);
  await page.locator("#events").hover();
  await page.mouse.wheel(0, -600);
  await page.locator("#events").evaluate((element) => { element.scrollTop -= 600; });
  await page.waitForTimeout(100);
  const anchor = await page.locator("#events").evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const item = [...element.querySelectorAll("[data-entry-key]")].find((item) => item.getBoundingClientRect().bottom > top + 1);
    return { key: item.dataset.entryKey, offset: item.getBoundingClientRect().top - top };
  });
  await page.locator("#message").fill("Short draft");
  const key = await page.evaluate((value) => CSS.escape(value), anchor.key);
  const offset = await page.locator(`[data-entry-key="${key}"]`).evaluate((element) =>
    element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
  expect(Math.abs(offset - anchor.offset)).toBeLessThan(2);
  await page.locator("#events").focus();
  await page.keyboard.press("End");
  await page.locator("#message").fill("Line one\nLine two\nLine three\nLine four\nLine five\nLine six\nLine seven");
  const bottom = await page.locator("#events").evaluate((element) => -element.scrollTop);
  expect(Math.abs(bottom)).toBeLessThan(2);
});

test("backgrounding retains an open task dialog and refreshes its result on activation", async ({ page, request }) => {
  await openConversation(page, request);
  const event = (type, data) => request.post(`${CONTROL_URL}/events`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { type, data },
  });
  await event("tool.execution_start", { toolCallId: "activation-task", toolName: "view", arguments: "Pending input", detailsCaptured: true });
  const badge = page.locator('.tool-call[data-tool-call-id="activation-task"] .tool-badge');
  await badge.click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('#tool-dialog [data-tool-field="arguments"]')).toContainText("Pending input");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await event("tool.execution_complete", { toolCallId: "activation-task", success: true, output: "Result completed in background", detailsCaptured: true });
  await expect(page.locator("#tool-dialog")).not.toContainText("Result completed in background");
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("Result completed in background");
  await page.locator("#tool-dialog-close").click();
  await expect(page.locator("#tool-dialog")).toBeHidden();
});

test("the sidebar scrollbar is pointer-only and has no end buttons", async ({ page, request }) => {
  await openConversation(page, request, { manySessions: 60 });
  const rail = page.locator("#session-browser .registry-scroll");
  await page.locator("#events").hover();
  await page.locator(".session-card").first().focus();
  const appearance = () => rail.evaluate((element) => {
    const parts = CSS.supports("selector(::-webkit-scrollbar)");
    return { color: parts ? getComputedStyle(element, "::-webkit-scrollbar-thumb").backgroundColor : getComputedStyle(element).scrollbarColor,
      width: element.clientWidth, buttons: parts ? getComputedStyle(element, "::-webkit-scrollbar-button").display : null };
  });
  const idle = await appearance();
  expect(await rail.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  expect(idle.color).toContain("rgba(0, 0, 0, 0)");
  if (idle.buttons !== null) expect(idle.buttons).toBe("none");
  await page.locator("#session-search").hover();
  await expect.poll(async () => (await appearance()).color).not.toBe(idle.color);
  const hovered = await appearance();
  expect(hovered.color).not.toBe(idle.color);
  expect(hovered.width).toBe(idle.width);
  await page.locator("#events").hover();
  expect(await appearance()).toEqual(idle);
});
