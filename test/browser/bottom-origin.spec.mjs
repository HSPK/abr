import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}

test("native bottom origin stays pinned before delayed height measurements run", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { VirtualList } = await import("/test-harness.js");
    const viewport = document.createElement("div");
    viewport.style.cssText = "position:fixed;width:300px;height:240px;overflow:auto;overflow-anchor:none";
    document.body.append(viewport);
    const list = new VirtualList({ viewport, origin: "end", estimate: () => 40, render: item => {
      const row = document.createElement("div");
      row.style.height = "40px";
      row.textContent = item.key;
      return row;
    } });
    const items = Array.from({ length: 30 }, (_, sequence) => ({ sequence, key: `row-${sequence}`, revision: "1" }));
    list.setItems(items, { follow: true });
    const last = list.cache.get("row-29").element;
    const bottom = () => last.parentElement.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom;
    const initial = { offset: viewport.scrollTop, bottom: bottom() };
    list.cache.get("row-28").element.style.height = "340px";
    const growing = { offset: viewport.scrollTop, bottom: bottom() };
    list.cache.get("row-28").element.style.height = "10px";
    const shrinking = { offset: viewport.scrollTop, bottom: bottom() };
    await new Promise(resolve => setTimeout(resolve, 200));
    const following = list.following;
    list.clear();
    viewport.remove();
    return { initial, growing, shrinking, following };
  });
  for (const phase of [result.initial, result.growing, result.shrinking]) {
    expect(Math.abs(phase.offset)).toBeLessThan(1);
    expect(Math.abs(phase.bottom)).toBeLessThan(1);
  }
  expect(result.following).toBe(true);
});

test("bottom-origin reading anchors survive delayed measurements and prepends", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { VirtualList } = await import("/test-harness.js");
    const viewport = document.createElement("div");
    viewport.style.cssText = "position:fixed;width:300px;height:240px;overflow:auto;overflow-anchor:none";
    document.body.append(viewport);
    const list = new VirtualList({ viewport, origin: "end", estimate: () => 40, render: item => {
      const row = document.createElement("div");
      row.style.height = "40px";
      row.textContent = item.key;
      return row;
    } });
    const items = Array.from({ length: 60 }, (_, sequence) => ({ sequence, key: `row-${sequence}`, revision: "1" }));
    list.setItems(items, { follow: true });
    list.scrollToSequence(30);
    const offset = () => list.cache.get("row-30").element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    const initial = offset();
    list.cache.get("row-28").element.style.height = "240px";
    viewport.dispatchEvent(new Event("scroll"));
    await new Promise(resolve => setTimeout(resolve, 200));
    const resized = offset();
    list.setItems([...Array.from({ length: 20 }, (_, index) => ({
      sequence: index - 20, key: `older-${index}`, revision: "1",
    })), ...items], { follow: false });
    await new Promise(resolve => setTimeout(resolve, 200));
    const prepended = offset(), following = list.following;
    list.clear();
    viewport.remove();
    return { initial, resized, prepended, following };
  });
  expect(Math.abs(result.resized - result.initial)).toBeLessThan(1);
  expect(Math.abs(result.prepended - result.initial)).toBeLessThan(1);
  expect(result.following).toBe(false);
});

test("explicit navigation accounts for the leading space of a short bottom-aligned window", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { VirtualList } = await import("/test-harness.js");
    const viewport = document.createElement("div");
    viewport.style.cssText = "position:fixed;width:300px;height:240px;overflow:auto;overflow-anchor:none";
    document.body.append(viewport);
    const list = new VirtualList({ viewport, origin: "end", render: item => {
      const row = document.createElement("div");
      row.style.height = "40px";
      row.textContent = item.key;
      return row;
    } });
    const items = [{ sequence: 1, key: "short", revision: "1" }];
    list.setItems(items, { follow: true });
    const offset = () => list.cache.get("short").element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    const initial = offset();
    list.scrollToSequence(1);
    const selected = offset();
    list.setItems(items, { follow: true });
    const restored = offset();
    list.clear();
    viewport.remove();
    return { initial, selected, restored };
  });
  expect(result.initial).toBeGreaterThan(100);
  expect(Math.abs(result.selected)).toBeLessThan(1);
  expect(Math.abs(result.restored - result.initial)).toBeLessThan(1);
});

test("bottom-origin fractional heights do not ratchet bottom slack or break following on horizontal gestures", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { VirtualList } = await import("/test-harness.js");
    const viewport = document.createElement("div");
    viewport.style.cssText = "position:fixed;width:300px;height:240px;overflow:auto;overflow-anchor:none";
    document.body.append(viewport);
    const list = new VirtualList({ viewport, origin: "end", endPadding: 24, estimate: () => 40, render: item => {
      const row = document.createElement("div");
      row.style.height = "40.3px";
      row.textContent = item.key;
      return row;
    } });
    const items = Array.from({ length: 30 }, (_, sequence) => ({ sequence, key: `row-${sequence}`, revision: "1" }));
    list.setItems(items, { follow: true });
    // Horizontal wheel with slight vertical drift must not disable following or grow bottom spacer.
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaX: 40, deltaY: -4 }));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const followingAfterWheel = list.following;
    const spacerInitial = parseFloat(list.bottom.style.height);
    // Even if following is false at scrollTop=0 with fractional totalHeight, repeated draws must not ratchet bottom spacer.
    list.following = false;
    for (let i = 0; i < 15; i++) {
      list.draw(list.scrollTop, 0, false, undefined, "keep");
      list.refreshLayout();
    }
    const spacerAfterDraws = parseFloat(list.bottom.style.height);
    // Intentional navigation slack near the end stays preserved and does not ratchet on repeated draws.
    list.scrollToSequence(29);
    const spacerAfterJump = parseFloat(list.bottom.style.height);
    for (let i = 0; i < 10; i++) {
      list.draw(list.scrollTop, 0, false, undefined, "keep");
      list.refreshLayout();
    }
    const spacerAfterJumpDraws = parseFloat(list.bottom.style.height);
    list.clear();
    viewport.remove();
    return { followingAfterWheel, spacerInitial, spacerAfterDraws, spacerAfterJump, spacerAfterJumpDraws };
  });
  expect(result.followingAfterWheel).toBe(true);
  expect(result.spacerAfterDraws).toBe(result.spacerInitial);
  expect(result.spacerAfterJump).toBeGreaterThan(100);
  expect(result.spacerAfterJumpDraws).toBe(result.spacerAfterJump);
});

for (const width of [1440, 390]) test(`initial loading and an aged session restore start at the bottom at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { smoothHistory: 60, longMessages: true });
  await control(request, "events", { id: DOCS, data: { content: "Another session" } });
  const toolReads = [];
  page.on("request", request => { if (request.url().includes("/tool-calls/")) toolReads.push(request.url()); });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  const select = async id => {
    const card = page.locator(`.session-card[data-session-id="${id}"]`);
    if (!await card.isVisible() || await card.evaluate(element => Boolean(element.closest("[inert]")))) await page.locator("#sessions-tab").click();
    await card.click();
  };
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Response 0059");
  await expect.poll(() => page.locator("#events").evaluate(element => Math.abs(element.scrollTop))).toBeLessThan(1);
  await select(DOCS);
  await expect(page.locator("#events")).toContainText("Another session");
  await page.clock.setFixedTime(new Date(Date.now() + 5 * 60 * 1000));
  await select(PAYMENTS);
  await expect(page.locator("#events")).toContainText("Response 0059");
  await expect.poll(() => page.locator("#events").evaluate(element => Math.abs(element.scrollTop))).toBeLessThan(1);
  await page.locator("#events").evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -200 }));
    element.scrollTop = -200;
  });
  await expect.poll(() => page.locator("#events").evaluate(element => element.scrollTop)).toBeLessThan(-100);
  expect(toolReads).toEqual([]);
});
