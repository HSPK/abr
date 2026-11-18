import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openUserIndex } from "./panels.mjs";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function setup(page, edge) {
  await page.goto("/");
  await page.evaluate(async edge => {
    const { VirtualList } = await import("/test-harness.js");
    const viewport = document.createElement("div");
    viewport.id = "elastic-fixture";
    viewport.style.cssText = "position:fixed;top:80px;left:20px;width:300px;height:240px;overflow:auto;overscroll-behavior:contain;background:white;z-index:1000";
    document.body.append(viewport);
    const items = Array.from({ length: 100 }, (_, index) => ({ key: `row-${index}`, revision: "1", sequence: index + 1 }));
    const scrolls = [];
    const list = new VirtualList({ viewport, estimate: () => 40, rowGap: () => 0, onScroll: state => scrolls.push(state),
      render: item => {
        const row = document.createElement("div");
        row.textContent = item.key;
        row.style.height = "40px";
        return row;
      } });
    list.setItems(items, { follow: edge === "end" });
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    const writes = [];
    let stretched = null;
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true, get: () => stretched ?? native.get.call(viewport),
      set: value => { writes.push(value); stretched = null; native.set.call(viewport, value); },
    });
    let mutations = 0;
    const observer = new MutationObserver(records => { mutations += records.length; });
    observer.observe(viewport, { childList: true, attributes: true, subtree: true });
    window.elasticFixture = {
      viewport, list, items, writes, scrolls,
      get mutations() { return mutations; },
      stretch(value) {
        if (value >= 0 && value <= viewport.scrollHeight - viewport.clientHeight) {
          stretched = null;
          native.set.call(viewport, value);
        } else stretched = value;
        viewport.dispatchEvent(new Event("scroll"));
      },
      release(scrollend = true) {
        stretched = null;
        viewport.dispatchEvent(new TouchEvent("touchend", { touches: [] }));
        viewport.dispatchEvent(new Event("scroll"));
        if (scrollend) viewport.dispatchEvent(new Event("scrollend"));
      },
    };
  }, edge);
  await expect.poll(() => page.evaluate(() => {
    const { list } = window.elasticFixture;
    return list.measureFrame + list.scrollFrame;
  })).toBe(0);
}

for (const edge of ["start", "end"]) test(`native ${edge} rebound is not clamped or stretched by the virtual list`, async ({ page }) => {
  await setup(page, edge);
  const before = await page.evaluate(edge => {
    const f = window.elasticFixture;
    const maximum = f.viewport.scrollHeight - f.viewport.clientHeight;
    f.viewport.dispatchEvent(new TouchEvent("touchstart", { touches: [new Touch({
      identifier: 1, target: f.viewport, clientY: 100,
    })] }));
    f.viewport.dispatchEvent(new TouchEvent("touchmove", { touches: [new Touch({
      identifier: 1, target: f.viewport, clientY: edge === "start" ? 150 : 50,
    })] }));
    f.writes.length = 0;
    const before = { spacer: f.list.bottom.style.height, height: f.viewport.scrollHeight, mutations: f.mutations };
    f.stretch(edge === "start" ? -80 : maximum + 80);
    const additional = Array.from({ length: 10 }, (_, index) => ({
      key: `new-${index}`, revision: "1", sequence: edge === "start" ? index - 10 : 101 + index,
    }));
    f.list.setItems(edge === "start" ? [...additional, ...f.items] : [...f.items, ...additional], { follow: edge === "end" });
    f.list.requestLayout();
    return before;
  }, edge);
  await page.waitForTimeout(180);
  expect(await page.evaluate(() => {
    const f = window.elasticFixture;
    return { writes: f.writes, spacer: f.list.bottom.style.height, height: f.viewport.scrollHeight, mutations: f.mutations, items: f.list.items.length };
  })).toEqual({ writes: [], ...before, items: 100 });
  await page.evaluate(() => window.elasticFixture.release());
  await expect.poll(() => page.evaluate(() => window.elasticFixture.list.items.length)).toBe(110);
  expect(await page.evaluate(() => window.elasticFixture.list.overscrolling)).toBe(false);
  const result = await page.evaluate(() => {
    const { viewport, list, scrolls } = window.elasticFixture;
    return { top: viewport.scrollTop, bottom: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
      following: list.following, invalidRead: scrolls.some(state => state.top < 0 || state.bottom < -1) };
  });
  expect(result.invalidRead).toBe(false);
  if (edge === "start") expect(result.top).toBe(400);
  else { expect(result.bottom).toBe(0); expect(result.following).toBe(true); }
});

test("rebound settlement has a fallback and a session clear cancels queued rendering", async ({ page }) => {
  await setup(page, "start");
  await page.evaluate(() => {
    const f = window.elasticFixture;
    f.stretch(-60);
    f.list.setItems(f.items.slice(0, 80));
    f.release(false);
  });
  await expect.poll(() => page.evaluate(() => window.elasticFixture.list.items.length)).toBe(80);
  await page.evaluate(() => {
    const f = window.elasticFixture;
    f.stretch(-60);
    f.list.setItems(f.items);
    f.list.clear();
    f.release(false);
  });
  await page.waitForTimeout(180);
  expect(await page.evaluate(() => window.elasticFixture.list.items.length)).toBe(0);
  await expect(page.locator("#elastic-fixture .virtual-item")).toHaveCount(0);
});

test("explicit navigation overrides an active rebound instead of trapping the reader", async ({ page }) => {
  await setup(page, "start");
  const top = await page.evaluate(() => {
    const f = window.elasticFixture;
    f.stretch(-80);
    f.list.scrollToSequence(50);
    return f.viewport.scrollTop;
  });
  expect(top).toBe(49 * 40);
  expect(await page.evaluate(() => window.elasticFixture.list.overscrolling)).toBe(false);
});

test("hiding a rebounding view retains the newest queued data for activation", async ({ page }) => {
  await setup(page, "start");
  await page.evaluate(() => {
    const f = window.elasticFixture;
    f.stretch(-60);
    f.list.setItems(f.items.slice(0, 80));
    f.list.setVisible(false);
    f.release(false);
    f.list.setVisible(true);
  });
  await expect(page.locator("#elastic-fixture")).toHaveAttribute("data-total-items", "80");
  await expect.poll(() => page.evaluate(() => window.elasticFixture.list.layoutRows.length)).toBe(80);
});

test("incoming rows and automatic reveals wait for touch scrolling, but explicit jumps remain available", async ({ page }) => {
  await setup(page, "start");
  await page.evaluate(() => {
    const f = window.elasticFixture;
    f.viewport.dispatchEvent(new TouchEvent("touchstart", { touches: [new Touch({ identifier: 1, target: f.viewport, clientY: 100 })] }));
    f.list.setItems(f.items.slice(0, 80));
    f.list.reveal("row-60", { interrupt: false });
  });
  expect(await page.evaluate(() => ({
    top: window.elasticFixture.viewport.scrollTop, count: window.elasticFixture.list.items.length,
  }))).toEqual({ top: 0, count: 100 });
  await page.evaluate(() => window.elasticFixture.release());
  await expect(page.locator("#elastic-fixture")).toHaveAttribute("data-total-items", "80");
  await page.evaluate(() => {
    const f = window.elasticFixture;
    f.viewport.dispatchEvent(new TouchEvent("touchstart", { touches: [new Touch({ identifier: 2, target: f.viewport, clientY: 100 })] }));
    f.list.setItems(f.items, { anchor: { key: "row-50", offset: 0 } });
  });
  expect(await page.evaluate(() => window.elasticFixture.viewport.scrollTop)).toBe(2000);
});

test("reversing away from an elastic edge keeps the still-active touch in control", async ({ page }) => {
  await setup(page, "start");
  await page.evaluate(() => {
    const f = window.elasticFixture;
    f.viewport.dispatchEvent(new TouchEvent("touchstart", { touches: [new Touch({ identifier: 1, target: f.viewport, clientY: 100 })] }));
    f.stretch(-60);
    f.list.setItems(f.items.slice(0, 80));
    f.stretch(80);
  });
  await page.waitForTimeout(180);
  expect(await page.evaluate(() => ({
    count: window.elasticFixture.list.items.length, interacting: window.elasticFixture.list.interacting,
  }))).toEqual({ count: 100, interacting: true });
  await page.evaluate(() => window.elasticFixture.release());
  await expect(page.locator("#elastic-fixture")).toHaveAttribute("data-total-items", "80");
});

test("mobile chat accepts native touch scrolling without changing its draft or page position", async ({ page, context, request }, info) => {
  const reset = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { smoothHistory: 80 },
  });
  expect(reset.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Response 0079");
  await page.evaluate(() => document.fonts.ready);
  await page.locator("#message").fill("Keep this draft while scrolling");
  const viewport = page.locator("#events");
  const before = await viewport.evaluate(element => element.scrollTop);
  const bounds = await viewport.boundingBox();
  const x = bounds.x + bounds.width / 2, y = bounds.y + 100;
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let step = 1; step <= 12; step++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + step * 20 }] });
      await page.waitForTimeout(16);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => viewport.evaluate(element => element.scrollTop)).toBeLessThan(before - 100);
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(page.locator("#message")).toHaveValue("Keep this draft while scrolling");
    expect(await page.evaluate(() => scrollY)).toBe(0);
    expect(await viewport.locator(".virtual-item").count()).toBeLessThanOrEqual(400);
    await page.screenshot({ path: info.outputPath("mobile-chat-scroll.png"), animations: "disabled" });
  } finally { await cdp.detach(); }
});

test("the right-hand indicator does not snap back to live messages during a manual scroll", async ({ page, request }, info) => {
  const headers = { authorization: `Bearer ${TEST_TOKEN}` };
  expect((await request.post(`${CONTROL_URL}/reset`, { headers, data: { smoothHistory: 120 } })).ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Response 0119");
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "120");
  await openUserIndex(page);
  const markers = page.locator("#user-message-markers");
  await expect(markers).toHaveAttribute("data-total-items", "24");
  await expect(markers).toHaveCSS("overscroll-behavior-y", "contain");
  await expect(markers).toHaveCSS("overflow-anchor", "none");
  await markers.evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    element.scrollTop = 120;
    element.dispatchEvent(new TouchEvent("touchstart", { touches: [new Touch({ identifier: 1, target: element, clientY: 100 })] }));
  });
  expect((await request.post(`${CONTROL_URL}/events`, { headers, data: { type: "user.message", data: { content: "A new live user message" } } })).ok()).toBe(true);
  await expect(page.locator("#events")).toContainText("A new live user message");
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "121");
  await expect(markers).toHaveAttribute("data-total-items", "24");
  expect(await markers.evaluate(element => element.scrollTop)).toBe(120);
  const anchor = await markers.evaluate(viewport => {
    const top = viewport.getBoundingClientRect().top;
    const row = [...viewport.querySelectorAll(".message-marker")].find(element => element.getBoundingClientRect().bottom > top);
    return { key: row.closest(".virtual-item").dataset.virtualKey, offset: row.getBoundingClientRect().top - top };
  });
  await markers.evaluate(element => element.dispatchEvent(new TouchEvent("touchend", { touches: [] })));
  await expect(markers).toHaveAttribute("data-total-items", "72");
  const row = markers.locator(`[data-virtual-key="${anchor.key}"] .message-marker`);
  await expect(row).toBeVisible();
  await expect.poll(() => row.evaluate((element, offset) => {
    const top = document.getElementById("user-message-markers").getBoundingClientRect().top;
    return Math.abs(element.getBoundingClientRect().top - top - offset);
  }, anchor.offset)).toBeLessThan(2);
  await page.screenshot({ path: info.outputPath("mobile-indicator-scroll.png"), animations: "disabled" });
  await markers.locator(".message-marker").first().tap();
  await expect(page.locator(".user-anchor-active")).toBeVisible();
});
