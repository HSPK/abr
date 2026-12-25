import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openSidebar, openUserIndex } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, content = "Retry strategy") {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await select(page, PAYMENTS);
  await expect(page.locator("#events")).toContainText(content);
  await expect(page.locator("#history-syncing")).toBeHidden();
}
async function select(page, id) {
  const card = page.locator(`.session-card[data-session-id="${id}"]`);
  await card.waitFor({ state: "attached" });
  await openSidebar(page);
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") {
    await page.locator("#sessions-tab").click();
  }
  await card.click();
}
async function frames(page, count = 8) {
  return page.evaluate(async count => {
    const samples = [];
    for (let index = 0; index < count; index++) {
      await new Promise(requestAnimationFrame);
      const viewport = document.getElementById("events"), bounds = viewport.getBoundingClientRect();
      const visible = [...viewport.querySelectorAll(".event,.activity-entry")].filter(element => {
        const box = element.getBoundingClientRect();
        return box.bottom > bounds.top && box.top < bounds.bottom;
      });
      samples.push({ items: Number(viewport.dataset.totalItems), visible: visible.length,
        opacity: getComputedStyle(viewport.querySelector(".virtual-rows")).opacity });
    }
    return samples;
  }, count);
}
async function olderReading(page) {
  const events = page.locator("#events");
  const oldest = Number(await events.getAttribute("data-oldest-sequence"));
  await events.evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1200 }));
    element.scrollTop = -element.scrollHeight;
  });
  await expect.poll(async () => Number(await events.getAttribute("data-oldest-sequence"))).toBeLessThan(oldest);
  await expect(events).toHaveAttribute("aria-busy", "false");
  await events.evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1200 }));
    element.scrollTop = 1000 - (element.scrollHeight - element.clientHeight);
  });
  await expect(events).not.toContainText("Response 0249");
  return reading(page);
}
async function reading(page) {
  await frames(page, 2);
  return page.locator("#events").evaluate(viewport => {
    const top = viewport.getBoundingClientRect().top;
    const row = [...viewport.querySelectorAll(".event")].find(element => element.getBoundingClientRect().bottom > top + 2);
    const content = row.querySelector(":scope > .event-content, :scope > .markdown");
    return { key: row.dataset.entryKey, offset: content.getBoundingClientRect().top - top };
  });
}
async function expectAnchor(page, anchor) {
  const row = page.locator(`.event[data-entry-key="${anchor.key}"]`);
  await expect(row).toBeVisible();
  await expect.poll(() => row.evaluate((element, offset) => {
    const top = document.getElementById("events").getBoundingClientRect().top;
    return Math.abs(element.querySelector(":scope > .event-content, :scope > .markdown").getBoundingClientRect().top - top - offset);
  }, anchor.offset)).toBeLessThan(2);
}
const bootstrap = response => new URL(response.url()).pathname === `/api/sessions/${encodeURIComponent(PAYMENTS)}/bootstrap`;
test.beforeEach(async ({ request }) => { await control(request, "reset"); });
test.afterEach(async ({ request }) => { expect((await control(request, "commands")).commands).toEqual([]); });

for (const width of [1440, 390]) test.describe(`coherent timeline handoff at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, isMobile: width === 390, hasTouch: width === 390 });

  test("repeated source invalidations never remove an already displayed cached window", async ({ page, request }) => {
    await login(page);
    await select(page, DOCS);
    await expect(page.locator("#events")).toContainText("Documentation build");
    let entered = 0, releaseFirst, releaseSecond;
    const first = new Promise(resolve => { releaseFirst = resolve; });
    const second = new Promise(resolve => { releaseSecond = resolve; });
    await page.route("**/api/sessions/**/bootstrap?*", async route => {
      if (!new URL(route.request().url()).pathname.includes("payments")) return route.continue();
      entered++;
      if (entered === 1) {
        await first;
        await route.fulfill({ status: 409, json: { code: "history_changed", error: "Binding changed during reload" } });
      } else {
        if (entered === 2) await second;
        await route.continue();
      }
    });
    try {
      await control(request, "native-history", { rotate: true, notify: false });
      await select(page, PAYMENTS);
      await expect.poll(() => entered).toBe(1);
      await expect(page.locator("#events")).toContainText("Retry strategy");
      await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 1500; });
      releaseFirst();
      await expect.poll(() => entered).toBe(2);
      const samples = await frames(page);
      expect(samples.every(sample => sample.items > 0 && sample.visible > 0 && sample.opacity === "1")).toBe(true);
      await expect(page.locator("#events")).not.toHaveAttribute("data-cache-state", "fresh");
      releaseSecond();
      await expect(page.locator("#history-syncing")).toBeHidden();
      await expect(page.locator("#events")).toContainText("Retry strategy");
    } finally { releaseFirst(); releaseSecond(); }
  });

  test("an epoch rollover relocates the reading anchor by identity before replacing the window", async ({ page, request }, info) => {
    await control(request, "reset", { smoothHistory: 250 });
    await login(page, "Response 0249");
    const anchor = await olderReading(page), reads = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname.endsWith(`/events/${anchor.key.slice(6)}`)) reads.push(new URL(request.url()));
    });
    const reloaded = page.waitForResponse(bootstrap);
    await control(request, "native-history", { rotate: true });
    await reloaded;
    await expect(page.locator("#history-syncing")).toBeHidden();
    await expectAnchor(page, anchor);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(url => url.searchParams.has("historyEpoch") && !url.searchParams.has("sequence"))).toBe(true);
    expect((await frames(page)).every(sample => sample.visible > 0)).toBe(true);
    await page.screenshot({ path: info.outputPath("preserved-epoch-anchor.png"), animations: "disabled" });
  });

  test("generation rebinding leaves the reading window in place without bootstrapping it again", async ({ page, request }) => {
    await control(request, "reset", { smoothHistory: 250 });
    await login(page, "Response 0249");
    const anchor = await olderReading(page);
    let bootstraps = 0;
    page.on("request", request => { if (bootstrap(request)) bootstraps++; });
    const synced = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/sync"));
    await control(request, "session", { id: PAYMENTS, patch: { generation: "rebound-history" } });
    await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "rebound-history");
    await synced;
    await expect(page.locator("#history-syncing")).toBeHidden();
    await expectAnchor(page, anchor);
    expect(bootstraps).toBe(0);
    expect((await frames(page)).every(sample => sample.visible > 0 && sample.opacity === "1")).toBe(true);
  });

  test("scrolling during source preparation supersedes the older requested anchor", async ({ page, request }) => {
    await control(request, "reset", { smoothHistory: 250 });
    await login(page, "Response 0249");
    const anchor = await olderReading(page);
    let entered = false, release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route(`**/events/${anchor.key.slice(6)}?*`, async route => {
      if (!entered) { entered = true; await gate; }
      await route.continue();
    });
    try {
      await control(request, "native-history", { rotate: true });
      await expect.poll(() => entered).toBe(true);
      await page.locator("#events").evaluate(element => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: 500 }));
        element.scrollTop += 500;
      });
      const current = await reading(page);
      expect(current.key).not.toBe(anchor.key);
      release();
      await expect(page.locator("#history-syncing")).toBeHidden();
      await expectAnchor(page, current);
      expect((await frames(page)).every(sample => sample.visible > 0)).toBe(true);
    } finally { release(); }
  });

  test("new-epoch content with unchanged event IDs replaces cached DOM only at commit", async ({ page, request }) => {
    await login(page);
    await openUserIndex(page);
    const marker = page.locator("#user-message-markers .message-marker").first();
    await expect(marker).toBeVisible();
    const timestamp = "2026-01-02T03:04:05.000Z";
    await page.route("**/api/sessions/**/bootstrap?*", async route => {
      const response = await route.fetch(), data = await response.json();
      if (new URL(route.request().url()).pathname.includes("payments")) {
        for (const entry of data.events.events) if (entry.event.type === "assistant.message") {
          entry.event.data.content = "Same event identity, corrected native reply.";
        }
        for (const entry of data.users.messages) entry.timestamp = timestamp;
      }
      await route.fulfill({ response, json: data });
    });
    await control(request, "native-history", { rotate: true });
    await expect(page.locator("#events")).toContainText("Same event identity, corrected native reply.");
    await expect(page.locator("#events")).not.toContainText("Retry strategy");
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
    await expect(marker.locator("time")).toHaveAttribute("datetime", timestamp);
  });

  if (width === 390) test("a prepared source waits for an active touch before committing the anchored window", async ({ page, request }) => {
    await control(request, "reset", { smoothHistory: 250 });
    await login(page, "Response 0249");
    const anchor = await olderReading(page);
    await page.locator("#events").evaluate(element => {
      const touch = new Touch({ identifier: 1, target: element, clientX: 180, clientY: 400 });
      element.dispatchEvent(new TouchEvent("touchstart", { touches: [touch] }));
    });
    const prepared = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.includes("payments") && url.pathname.endsWith("/events") && url.searchParams.has("after");
    });
    await control(request, "native-history", { rotate: true });
    await prepared;
    expect((await frames(page, 12)).every(sample => sample.visible > 0 && sample.opacity === "1")).toBe(true);
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "refreshing");
    await expectAnchor(page, anchor);
    await page.locator("#events").evaluate(element => element.dispatchEvent(new TouchEvent("touchend", { touches: [] })));
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
    await expect(page.locator("#history-syncing")).toBeHidden();
    await expectAnchor(page, anchor);
  });

  for (const count of [20, 120]) test(`an open search rereads its query across an epoch rollover with ${count} users`, async ({ page, request }) => {
    await control(request, "reset", { smoothHistory: count });
    await login(page, `Response ${String(count - 1).padStart(4, "0")}`);
    await openUserIndex(page);
    const panel = page.locator("#user-index-panel"), search = page.locator("#user-index-search");
    await search.fill("User request 0001");
    await expect(panel.locator(".message-marker")).toHaveCount(1);
    await expect(panel.locator(".message-marker")).toContainText("User request 0001");
    let queries = 0;
    page.on("request", item => {
      const url = new URL(item.url());
      if (url.pathname.endsWith("/user-window") && url.searchParams.get("q") === "User request 0001") queries++;
    });
    const reloaded = page.waitForResponse(bootstrap);
    await control(request, "native-history", { rotate: true });
    await reloaded;
    await expect.poll(() => queries).toBeGreaterThan(0);
    await expect(panel).toBeVisible();
    await expect(search).toHaveValue("User request 0001");
    await expect(search).toBeFocused();
    await expect(panel.locator(".message-marker")).toHaveCount(1);
    await expect(panel.locator(".message-marker")).toContainText("User request 0001");
    await expect(panel.locator(".navigation-error")).toHaveCount(0);
    await expect(page.locator("#history-syncing")).toBeHidden();
  });

  test("a rewritten source replaces a selected old navigation window instead of marking it fresh", async ({ page, request }) => {
    await control(request, "reset", { smoothHistory: 120 });
    await login(page, "Response 0119");
    const overview = page.getByRole("slider", { name: "Conversation overview", exact: true });
    await overview.focus();
    await overview.press("Home");
    await overview.press("Enter");
    await expect(page.locator(".event.user.user-anchor-active")).toContainText("User request 0000");
    const reloaded = page.waitForResponse(bootstrap);
    await control(request, "native-history", { replace: true });
    await reloaded;
    await expect(page.locator("#events")).toContainText("Reply from rewritten native history");
    await expect(page.locator("#events")).not.toContainText("User request 0000");
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
    await expect(page.getByRole("status").filter({ hasText: /reading position.*no longer|reading position.*unavailable/i })).toBeVisible();
  });

  test("background reply recovery preserves the current picture without navigation dimming", async ({ page, request }) => {
    await control(request, "reset", { history: 1 });
    await control(request, "reply-recovery", { trailing: 3000 });
    let entered = false, release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route("**/api/sessions/**/events?*", async route => {
      const url = new URL(route.request().url());
      if (url.pathname.includes("payments") && url.searchParams.has("after")) { entered = true; await gate; }
      await route.continue();
    });
    try {
      await page.goto("/");
      await page.locator("#token").fill(TEST_TOKEN);
      await page.locator("#connect").click();
      await expandSessionProjects(page);
      await select(page, PAYMENTS);
      await expect.poll(() => entered).toBe(true);
      await expect(page.locator("#events")).toHaveAttribute("data-navigating", "false");
      await expect(page.locator("#events > .virtual-rows")).toHaveCSS("opacity", "1");
      expect((await frames(page)).every(sample => sample.visible > 0 && sample.opacity === "1")).toBe(true);
      release();
      await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
    } finally { release(); }
  });

  test("refresh prepares the saved reading window before publishing unrelated tail messages", async ({ page, request }) => {
    await control(request, "reset", { smoothHistory: 250 });
    await login(page, "Response 0249");
    const anchor = await olderReading(page);
    await expect.poll(() => page.evaluate(key => {
      return [...Object.values(sessionStorage)].some(value => {
        try { return JSON.parse(value).reading?.key === key; }
        catch { return false; }
      });
    }, anchor.key)).toBe(true);
    await page.addInitScript(key => {
      const sample = () => {
        const viewport = document.getElementById("events");
        if (viewport?.clientHeight && Number(viewport.dataset.totalItems) > 0) {
          const row = viewport.querySelector(`[data-entry-key="${key}"]`);
          const content = row?.querySelector(":scope > .event-content, :scope > .markdown");
          window.firstHistoryFrame = { key: row?.dataset.entryKey,
            offset: content ? content.getBoundingClientRect().top - viewport.getBoundingClientRect().top : null };
        } else requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }, anchor.key);
    let entered = false, release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route("**/api/sessions/**/events?*", async route => {
      const url = new URL(route.request().url());
      if (url.pathname.includes("payments") && url.searchParams.has("after")) { entered = true; await gate; }
      await route.continue();
    });
    try {
      await page.reload();
      await expect.poll(() => entered).toBe(true);
      expect(await page.evaluate(() => window.firstHistoryFrame)).toBeUndefined();
      release();
      await expectAnchor(page, anchor);
      const first = await page.evaluate(() => window.firstHistoryFrame);
      expect(first.key).toBe(anchor.key);
      expect(Math.abs(first.offset - anchor.offset)).toBeLessThan(2);
    } finally { release(); }
  });
});
