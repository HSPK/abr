import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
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
  await expect(page.locator("#history-syncing")).toBeHidden();
}
test.beforeEach(async ({ request }) => { await control(request, "reset", { deferCommands: true }); });

test("a small live append does not restyle the entire mounted history", async ({ page, request, browserName }) => {
  test.skip(browserName !== "chromium", "Requires Chromium style invalidation metrics");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await login(page);
  await page.evaluate(() => document.fonts.ready);
  const mounted = await page.locator("#events .virtual-rows *").count();
  const cdp = await page.context().newCDPSession(page);
  const complete = Promise.withResolvers();
  let largest = 0;
  cdp.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value) {
      if (event.name === "UpdateLayoutTree") largest = Math.max(largest, event.args.elementCount ?? 0);
    }
  });
  cdp.once("Tracing.tracingComplete", complete.resolve);
  await cdp.send("Tracing.start", { categories: "devtools.timeline" });
  try {
    await control(request, "events", { prefix: "Small live append" });
    await expect(page.locator("#events")).toContainText("Small live append");
    await expect(page.locator("#history-syncing")).toBeHidden();
  } finally {
    await cdp.send("Tracing.end");
    await complete.promise;
    await cdp.detach();
  }
  expect(largest).toBeGreaterThan(0);
  expect(largest).toBeLessThan(mounted);
});

test("notifications received during a slow sync are drained once without losing or duplicating messages", async ({ page, request }) => {
  await login(page);
  let release, active = 0, maximum = 0;
  await page.route(`**/api/sessions/${encodeURIComponent(PAYMENTS)}/sync?**`, async route => {
    maximum = Math.max(maximum, ++active);
    try {
      const response = await route.fetch(), data = await response.json();
      if (!release && data.events.events.some(item => item.event.data.content?.startsWith("First wave"))) {
        await new Promise(resolve => { release = resolve; });
      }
      await route.fulfill({ response });
    } finally { active--; }
  });
  try {
    await control(request, "events", { prefix: "First wave" });
    await expect.poll(() => typeof release).toBe("function");
    await control(request, "events", { prefix: "Second wave" });
    release();
    await expect(page.locator(".event.assistant").filter({ hasText: "First wave" })).toHaveCount(1);
    await expect(page.locator(".event.assistant").filter({ hasText: "Second wave" })).toHaveCount(1);
    await expect(page.locator("#history-syncing")).toBeHidden();
    expect(maximum).toBe(1);
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { release?.(); }
});

test("a temporary history failure preserves connection, draft and picture while retrying reads", async ({ page, request }) => {
  await login(page);
  await page.locator("#message").fill("Keep this unsent draft");
  let failures = 2, reads = 0;
  await page.route(`**/api/sessions/${encodeURIComponent(PAYMENTS)}/sync?**`, route => {
    reads++;
    return failures-- > 0 ? route.fulfill({ status: 503, json: { error: "Temporary native read failure" } }) : route.continue();
  });
  await control(request, "events", { prefix: "Recovered live update" });
  await expect(page.locator("#history-source-notice")).toContainText("Loaded messages are preserved");
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#message")).toHaveJSProperty("readOnly", false);
  await expect(page.locator("#message")).toHaveValue("Keep this unsent draft");
  await expect(page.locator("#events")).toContainText("Recovered live update");
  await expect(page.locator("#history-source-notice")).toBeHidden();
  expect(reads).toBeGreaterThanOrEqual(3);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("a late old-generation sync cannot replace the reconnected native source", async ({ page, request }) => {
  await login(page);
  let release;
  await page.route(`**/api/sessions/${encodeURIComponent(PAYMENTS)}/sync?**`, async route => {
    const response = await route.fetch();
    if (response.ok() && !release) {
      const data = await response.json();
      if (data.events.events.some(item => item.event.data.content?.startsWith("Obsolete binding"))) {
        await new Promise(resolve => { release = resolve; });
      }
    }
    await route.fulfill({ response });
  });
  try {
    await control(request, "events", { prefix: "Obsolete binding" });
    await expect.poll(() => typeof release).toBe("function");
    await control(request, "native-history", { replace: true });
    await control(request, "session", { id: PAYMENTS, patch: { generation: "reconnected" } });
    await expect(page.locator("#events")).toContainText("Reply from rewritten native history");
    release();
    await expect(page.locator("#history-syncing")).toBeHidden();
    await expect(page.locator("#events")).not.toContainText("Obsolete binding");
    await expect(page.locator("#events")).not.toContainText("Retry strategy");
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { release?.(); }
});

for (const width of [1440, 390]) test(`native handoff preserves the actual bubble and reading anchor at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await login(page);
  const text = "Keep this paragraph at the same reading position.\n\n".repeat(40);
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  await expect(page.locator(".local-message-status")).toHaveText("Pending");
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  await page.locator("#events").evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -180 }));
    element.scrollTop = -180;
  });
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const element = document.querySelector('.event.user[data-entry-key^="outgoing:"]');
    const viewport = document.getElementById("events");
    const offset = element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    window.__handoff = { element, offset, drift: 0, detached: false, done: false };
    const sample = () => {
      window.__handoff.detached ||= !element.isConnected;
      window.__handoff.drift = Math.max(window.__handoff.drift,
        Math.abs(element.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset));
      if (!window.__handoff.done) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await control(request, "command-result", { commandId: commands[0].id, status: "accepted", messageId: "stable-handoff" });
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "stable-handoff" } });
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
  await expect(page.locator("#history-syncing")).toBeHidden();
  await page.waitForTimeout(200);
  const motion = await page.evaluate(() => {
    const value = window.__handoff;
    value.done = true;
    return { drift: value.drift, detached: value.detached, connected: value.element.isConnected };
  });
  expect(motion.connected).toBe(true);
  expect(motion.detached).toBe(false);
  expect(motion.drift).toBeLessThan(2);
  await page.screenshot({ path: info.outputPath("stable-native-handoff.png"), animations: "disabled" });
  expect((await control(request, "commands")).commands).toHaveLength(1);
});
