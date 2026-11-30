import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function open(page, request) {
  await control(request, "reset", { smoothHistory: 30 });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Response 0029");
  await expect(page.locator("#history-syncing")).toBeHidden();
  await page.locator("#events").press("End");
  await expect.poll(() => atBottom(page)).toBeLessThan(2);
}
const atBottom = page => page.locator("#events").evaluate(element => Math.abs(element.scrollTop));
const isReply = entry => entry.event.data.content?.startsWith("Native recorded answer.");

test("returning to the tail clears old scroll direction before a delayed zero-delta scroll event", async ({ page }) => {
  await page.goto("/");
  const following = await page.evaluate(async () => {
    const { VirtualList } = await import("/test-harness.js");
    const viewport = document.createElement("div");
    viewport.style.cssText = "position:fixed;width:300px;height:240px;overflow:auto";
    document.body.append(viewport);
    const list = new VirtualList({ viewport, estimate: () => 40, render: item => {
      const row = document.createElement("div");
      row.style.height = "40px";
      row.textContent = item.key;
      return row;
    } });
    const items = Array.from({ length: 30 }, (_, sequence) => ({ sequence, key: `row-${sequence}`, revision: "1" }));
    list.setItems(items, { follow: true });
    list.scrollDirection = "older";
    list.setItems(items, { follow: true });
    await new Promise(resolve => setTimeout(resolve, 180));
    viewport.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return list.following;
  });
  expect(following).toBe(true);
});

test("a shrinking tail stays followed when the browser clamps before resize observation", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { VirtualList } = await import("/test-harness.js");
    const viewport = document.createElement("div");
    viewport.style.cssText = "position:fixed;width:300px;height:240px;overflow:auto;overflow-anchor:none";
    document.body.append(viewport);
    const scrolls = [];
    const list = new VirtualList({ viewport, estimate: () => 40, onScroll: state => scrolls.push(state),
      render: item => {
        const row = document.createElement("div");
        row.style.height = "40px";
        row.textContent = item.key;
        return row;
      } });
    const items = Array.from({ length: 30 }, (_, sequence) => ({ sequence, key: `row-${sequence}`, revision: "1" }));
    list.setItems(items, { follow: true });
    await new Promise(resolve => setTimeout(resolve, 180));
    const before = viewport.scrollTop;
    list.cache.get("row-29").element.style.height = "16px";
    const clamped = viewport.scrollTop;
    viewport.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return { before, clamped, following: list.following,
      bottom: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight,
      stopped: scrolls.some(state => !state.following) };
  });
  expect(result.before - result.clamped).toBe(24);
  expect(result.following).toBe(true);
  expect(result.stopped).toBe(false);
  expect(result.bottom).toBeLessThan(2);
});

async function delayNativeCommit(page) {
  let committed = false;
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), body = await response.json();
    const reply = body.events.events.find(isReply);
    if (!committed && reply) {
      const watermark = reply.sequence - 1;
      body.events.events = body.events.events.filter(entry => entry.sequence <= watermark);
      body.users.messages = body.users.messages.filter(entry => entry.sequence <= watermark);
      body.highWatermark = watermark;
      for (const part of [body.events, body.users]) {
        part.cursor = part.highWatermark = watermark;
        part.hasMore = false;
      }
    }
    await route.fulfill({ response, json: body });
  });
  return () => { committed = true; };
}

for (const width of [1440, 390]) test.describe(`reply scroll stability at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: width === 390, isMobile: width === 390 });

  test("a delayed body cannot jump to a reply that live synchronization has already displayed", async ({ page, request }) => {
    await open(page, request);
    const commit = await delayNativeCommit(page);
    let release, entered = false;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route("**/api/sessions/**/events/*", async route => {
      const response = await route.fetch(), body = await response.json();
      if (body.event?.data.content?.startsWith("Native recorded answer.")) { entered = true; await gate; }
      await route.fulfill({ response });
    });
    try {
      await control(request, "reply-recovery");
      await expect.poll(() => entered).toBe(true);
      commit();
      await control(request, "native-history");
      await expect(page.locator("#events")).toContainText("Native recorded answer.");
      await expect.poll(() => atBottom(page)).toBeLessThan(2);
      release();
      await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
      await expect(page.locator("#history-syncing")).toBeHidden();
      await expect.poll(() => atBottom(page)).toBeLessThan(2);
      await control(request, "events", { prefix: "Live updates still follow" });
      await expect(page.locator(".event.assistant").filter({ hasText: "Live updates still follow" })).toBeInViewport();
    } finally { release(); }
  });

  test("recovering a newly recorded reply preserves bottom following instead of selecting its first line", async ({ page, request }) => {
    await open(page, request);
    const commit = await delayNativeCommit(page);
    await control(request, "reply-recovery");
    await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
    await expect(page.locator("#history-syncing")).toBeHidden();
    await expect.poll(() => atBottom(page)).toBeLessThan(2);
    commit();
    await control(request, "events", { prefix: "The next response stays visible" });
    await expect(page.locator(".event.assistant").filter({ hasText: "The next response stays visible" })).toBeInViewport();
  });

  test("scrolling during a delayed recovery page keeps the chosen message in place", async ({ page, request }) => {
    await open(page, request);
    await delayNativeCommit(page);
    let release, entered = false;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route("**/api/sessions/**/events?**", async route => {
      const url = new URL(route.request().url());
      if (!url.searchParams.has("after") || url.searchParams.get("limit") !== "80") return route.continue();
      const response = await route.fetch();
      entered = true;
      await gate;
      await route.fulfill({ response });
    });
    try {
      await control(request, "reply-recovery");
      await expect.poll(() => entered).toBe(true);
      await page.locator("#events").evaluate((element, touch) => {
        if (touch) {
          const point = clientY => new Touch({ identifier: 1, target: element, clientX: 160, clientY });
          element.dispatchEvent(new TouchEvent("touchstart", { touches: [point(250)] }));
          element.dispatchEvent(new TouchEvent("touchmove", { touches: [point(430)] }));
          element.scrollTop -= 180;
          element.dispatchEvent(new TouchEvent("touchend", { touches: [] }));
        } else {
          element.dispatchEvent(new WheelEvent("wheel", { deltaY: -180 }));
          element.scrollTop -= 180;
        }
      }, width === 390);
      await page.evaluate(() => new Promise(resolve => {
        let frames = 15;
        const next = () => --frames ? requestAnimationFrame(next) : resolve();
        requestAnimationFrame(next);
      }));
      const anchor = await page.locator("#events").evaluate(element => {
        const top = element.getBoundingClientRect().top;
        const item = [...element.querySelectorAll(".event[data-entry-key]")].find(item => item.getBoundingClientRect().bottom > top + 2);
        return { key: item.dataset.entryKey, offset: item.getBoundingClientRect().top - top };
      });
      release();
      await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
      const item = page.locator(`[data-entry-key="${anchor.key}"]`);
      await expect(item).toBeVisible();
      await expect.poll(() => item.evaluate((element, offset) =>
        Math.abs(element.getBoundingClientRect().top - document.getElementById("events").getBoundingClientRect().top - offset), anchor.offset)).toBeLessThan(2);
      await expect(page.locator("#events")).not.toContainText("Recovered worktree reply end.");
      await expect(page.locator("#history-syncing")).toBeHidden();
    } finally { release(); }
  });
});
