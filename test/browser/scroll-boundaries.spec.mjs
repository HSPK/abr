import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openUserIndex } from "./panels.mjs";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function setup(page, edge = "start", origin = "start") {
  await page.goto("/");
  await page.evaluate(async ({ edge, origin }) => {
    const { VirtualList } = await import("/test-harness.js");
    const viewport = document.createElement("div");
    viewport.id = "scroll-fixture";
    viewport.className = "events";
    viewport.style.cssText = "position:fixed;top:80px;left:20px;width:300px;height:240px;background:white;z-index:1000";
    document.body.append(viewport);
    const items = Array.from({ length: 100 }, (_, index) => ({ key: `row-${index}`, revision: "1", sequence: index + 1 }));
    const list = new VirtualList({ viewport, origin, estimate: () => 40, rowGap: () => 0,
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
    window.scrollFixture = {
      viewport, list, items,
      touch() {
        viewport.dispatchEvent(new TouchEvent("touchstart", { touches: [new Touch({
          identifier: 1, target: viewport, clientY: 100,
        })] }));
      },
      release(scrollend = true) {
        viewport.dispatchEvent(new TouchEvent("touchend", { touches: [] }));
        if (scrollend) viewport.dispatchEvent(new Event("scrollend"));
      },
    };
  }, { edge, origin });
  await expect.poll(() => page.evaluate(() => {
    const { list } = window.scrollFixture;
    return list.measureFrame + list.scrollFrame;
  })).toBe(0);
}

async function swipe(context, page, viewport, distance) {
  const bounds = await viewport.boundingBox();
  const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2 - distance / 2;
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let step = 1; step <= 12; step++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + distance * step / 12 }] });
      await page.waitForTimeout(16);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally { await cdp.detach(); }
}

test("the session list scrolls normally and contains swipes at its boundaries", async ({ page, context, request }) => {
  const reset = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { manySessions: 100 } });
  expect(reset.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  const viewport = page.locator("#session-browser .registry-scroll");
  await expect(viewport).toHaveCSS("overscroll-behavior", "none");
  await viewport.evaluate(el => { el.scrollTop = 0; });
  await swipe(context, page, viewport, 100);
  expect(await viewport.evaluate(el => el.scrollTop)).toBe(0);
  await swipe(context, page, viewport, -100);
  await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

for (const origin of ["start", "end"]) for (const edge of ["start", "end"]) {
  test(`${origin}-origin messages stop at the ${edge} boundary and still accept history updates`, async ({ page, context }) => {
    await setup(page, edge, origin);
    const viewport = page.locator("#scroll-fixture");
    await expect(viewport).toHaveCSS("overscroll-behavior-y", "none");
    await expect(viewport).toHaveCSS("overscroll-behavior-x", "none");
    await swipe(context, page, viewport, edge === "start" ? 80 : -80);
    await expect.poll(() => page.evaluate(edge => {
      const { list } = window.scrollFixture;
      return Math.abs(edge === "start" ? list.scrollTop : list.distanceFromEnd);
    }, edge)).toBeLessThan(1);
    expect(await page.evaluate(() => scrollY)).toBe(0);
    await page.evaluate(edge => {
      const f = window.scrollFixture;
      const additional = Array.from({ length: 10 }, (_, index) => ({
        key: `new-${index}`, revision: "1", sequence: edge === "start" ? index - 10 : 101 + index,
      }));
      f.list.setItems(edge === "start" ? [...additional, ...f.items] : [...f.items, ...additional], { follow: edge === "end" });
    }, edge);
    await expect(viewport).toHaveAttribute("data-total-items", "110");
    await expect.poll(() => page.evaluate(edge => {
      const { list } = window.scrollFixture;
      return edge === "start" ? list.scrollTop : list.distanceFromEnd;
    }, edge)).toBeCloseTo(edge === "start" ? 400 : 0, 5);
  });
}

test("ordinary scroll settlement coalesces updates and clearing cancels pending rendering", async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const f = window.scrollFixture;
    f.touch();
    f.list.setItems(f.items.slice(0, 80));
    f.list.setItems(f.items.slice(0, 60));
    f.release(false);
  });
  await expect(page.locator("#scroll-fixture")).toHaveAttribute("data-total-items", "60");
  await page.evaluate(() => {
    const f = window.scrollFixture;
    f.touch();
    f.list.setItems(f.items);
    f.list.clear();
    f.release(false);
  });
  await page.waitForTimeout(180);
  await expect(page.locator("#scroll-fixture")).toHaveAttribute("data-total-items", "0");
  await expect(page.locator("#scroll-fixture .virtual-item")).toHaveCount(0);
});

test("hiding a touched view retains the newest queued data for activation", async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const f = window.scrollFixture;
    f.touch();
    f.list.setItems(f.items.slice(0, 80));
    f.list.setVisible(false);
    f.release(false);
    f.list.setVisible(true);
  });
  await expect(page.locator("#scroll-fixture")).toHaveAttribute("data-total-items", "80");
  await expect.poll(() => page.evaluate(() => window.scrollFixture.list.layoutRows.length)).toBe(80);
});

test("incoming rows and automatic reveals wait for touch scrolling, but explicit jumps remain available", async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const f = window.scrollFixture;
    f.touch();
    f.list.setItems(f.items.slice(0, 80));
    f.list.reveal("row-60", { interrupt: false });
  });
  expect(await page.evaluate(() => ({
    top: window.scrollFixture.viewport.scrollTop, count: window.scrollFixture.list.items.length,
  }))).toEqual({ top: 0, count: 100 });
  await page.evaluate(() => window.scrollFixture.release());
  await expect(page.locator("#scroll-fixture")).toHaveAttribute("data-total-items", "80");
  await page.evaluate(() => {
    const f = window.scrollFixture;
    f.touch();
    f.list.setItems(f.items, { anchor: { key: "row-50", offset: 0 } });
  });
  expect(await page.evaluate(() => window.scrollFixture.viewport.scrollTop)).toBe(2000);
});

test("mobile chat accepts native touch scrolling without changing its draft or page position", async ({ page, context, request }, info) => {
  const reset = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { smoothHistory: 80 },
  });
  expect(reset.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Response 0079");
  await page.evaluate(() => document.fonts.ready);
  await page.locator("#message").fill("Keep this draft while scrolling");
  const viewport = page.locator("#events");
  await expect(viewport).toHaveCSS("overscroll-behavior-y", "none");
  const before = await viewport.evaluate(element => element.scrollTop);
  await swipe(context, page, viewport, 240);
  await expect.poll(() => viewport.evaluate(element => element.scrollTop)).toBeLessThan(before - 100);
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Keep this draft while scrolling");
  expect(await page.evaluate(() => scrollY)).toBe(0);
  expect(await viewport.locator(".virtual-item").count()).toBeLessThanOrEqual(400);
  await page.screenshot({ path: info.outputPath("mobile-chat-scroll.png"), animations: "disabled" });
});

test("the right-hand indicator does not snap back to live messages during a manual scroll", async ({ page, request }, info) => {
  const headers = { authorization: `Bearer ${TEST_TOKEN}` };
  expect((await request.post(`${CONTROL_URL}/reset`, { headers, data: { smoothHistory: 120 } })).ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Response 0119");
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "120");
  await openUserIndex(page);
  const markers = page.locator("#user-message-markers");
  await expect(markers).toHaveAttribute("data-total-items", "24");
  await expect(markers).toHaveCSS("overscroll-behavior-y", "none");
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
