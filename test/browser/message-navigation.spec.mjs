import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
}
async function login(page, request, turns = 1500) {
  await control(request, "reset", { smoothHistory: turns });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText(`Response ${String(turns - 1).padStart(4, "0")}`);
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", String(turns));
}
async function openRange(page, fraction = .5) {
  const track = page.locator("#user-overview");
  const box = await track.boundingBox();
  await track.click({ position: { x: box.width / 2, y: box.height * fraction } });
  await expect(page.locator("#user-index-panel")).toBeVisible();
}

test("the overview contains only ticks and retains exact keyboard jumps", async ({ page, request }) => {
  await login(page, request, 10);
  await expect(page.locator(".overview-marker")).toHaveCount(10);
  await expect(page.locator(".overview-track,.navigation-action")).toHaveCount(0);
  const track = page.getByRole("slider", { name: "Conversation overview", exact: true });
  const before = await track.boundingBox();
  await track.focus();
  await track.press("Home");
  await expect(page.locator("#user-message-preview")).toContainText("User request 0000");
  await track.press("Enter");
  await expect(page.locator(".event.user.user-anchor-active")).toContainText("User request 0000");
  await expect(page.locator("#user-index-panel")).toBeHidden();
  await expect(page.getByRole("button", { name: /^(Return to previous reading position|Latest messages)$/ })).toHaveCount(0);
  expect(await track.boundingBox()).toEqual(before);
  await page.locator("#events").press("End");
  await expect(page.locator("#events")).toContainText("Response 0009");
});

for (const width of [1440, 390]) test(`large conversation navigation is bounded, searchable and exact at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const reads = [];
  page.on("request", request => {
    if (/\/(?:user-overview|user-window|user-messages)\?/.test(request.url()) || request.url().includes("/user-overview")) reads.push(request.url());
  });
  await login(page, request);
  expect(await page.locator(".overview-marker").count()).toBeLessThanOrEqual(48);
  expect(reads.filter(url => url.includes("/user-messages?before="))).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("overview-rail.png"), animations: "disabled" });
  const heading = await page.locator(".conversation-heading h1").boundingBox();
  await openRange(page);
  await expect(page.locator("#user-index-panel")).toBeInViewport({ ratio: 1 });
  const search = page.getByRole("searchbox", { name: "Find a question", exact: true });
  await expect(search).toBeFocused();
  await search.fill("User request 0420");
  const match = page.getByRole("button", { name: /Jump to user message: User request 0420/ });
  await expect(match).toBeVisible();
  await expect(page.locator(".navigation-summary")).toHaveText("1 result");
  expect((await page.locator("#user-index-panel").boundingBox()).height).toBeLessThan(300);
  expect(await page.locator(".message-marker").count()).toBeLessThanOrEqual(60);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.locator("#events").evaluate(element => element.scrollLeft)).toBe(0);
  expect((await page.locator(".conversation-heading h1").boundingBox()).x).toBe(heading.x);
  await page.screenshot({ path: info.outputPath("precise-message-search.png"), animations: "disabled" });
  await match.click();
  await expect(page.locator(".event.user.user-anchor-active")).toContainText("User request 0420");
  await expect(page.locator("#user-index-panel")).toBeHidden();
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#user-index-toggle").click();
  await expect(page.locator('.message-marker[aria-current="location"]')).toContainText("User request 0420");
  await page.locator("#user-index-close").click();
  await expect(page.locator(".overview-track,.navigation-action")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("simplified-overview.png"), animations: "disabled" });
  await page.locator("#events").press("End");
  await expect(page.locator("#events")).toContainText("Response 1499");
});

for (const firstFailure of [false, true]) test(`dragging keeps one index request in flight and reads only the final target, stale failure=${firstFailure}`, async ({ page, request }, info) => {
  await login(page, request);
  let release, windowReads = 0;
  const bodyReads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/events") && url.searchParams.has("after")) bodyReads.push(url);
  });
  await page.route("**/user-window?**", async route => {
    windowReads++;
    const response = await route.fetch();
    const first = windowReads === 1;
    if (first) await new Promise(resolve => { release = resolve; });
    if (first && firstFailure) await route.fulfill({ status: 503, json: { error: "Stale preview failed" } });
    else await route.fulfill({ response });
  });
  const box = await page.locator("#user-overview").boundingBox();
  try {
    await page.evaluate(() => {
      window.__navigationFrames = []; window.__captureNavigationFrames = true;
      let previous = performance.now();
      const sample = now => {
        if (!window.__captureNavigationFrames) return;
        if (window.__navigationFrames.length < 600) window.__navigationFrames.push(now - previous);
        previous = now;
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.mouse.move(box.x + 15, box.y + box.height * .25);
    await page.mouse.down();
    await page.mouse.move(box.x + 15, box.y + box.height * .3, { steps: 4 });
    await expect.poll(() => typeof release).toBe("function");
    await page.mouse.move(box.x + 15, box.y + box.height * .75, { steps: 30 });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const target = Number(await page.locator("#user-overview").getAttribute("aria-valuenow"));
    expect(bodyReads).toHaveLength(0);
    expect(windowReads).toBe(1);
    await page.mouse.up();
    expect(bodyReads).toHaveLength(0);
    const frames = await page.evaluate(() => { window.__captureNavigationFrames = false; return window.__navigationFrames.sort((a, b) => a - b); });
    release(); release = undefined;
    await expect(page.locator(".event.user.user-anchor-active")).toContainText(`User request ${String(target - 1).padStart(4, "0")}`);
    expect(windowReads).toBeLessThanOrEqual(2);
    expect(bodyReads).toHaveLength(1);
    const metrics = {
      userMessages: 1500, overviewNodes: await page.locator(".overview-marker").count(),
      windowRequests: windowReads, bodyRequestsDuringDrag: 0,
      frameP95Ms: frames[Math.floor(frames.length * .95)] ?? 0,
    };
    expect(metrics.frameP95Ms).toBeLessThan(100);
    await writeFile(info.outputPath("navigation-performance.json"), JSON.stringify(metrics, null, 2));
  } finally { release?.(); await page.mouse.up(); }
});

test("new questions do not move the overview under a held pointer", async ({ page, request }) => {
  await login(page, request, 100);
  const track = page.locator("#user-overview"), box = await track.boundingBox();
  await page.mouse.move(box.x + 15, box.y + box.height * .4);
  await page.mouse.down();
  const positions = await page.locator(".overview-marker").evaluateAll(nodes => nodes.map(node => node.style.top));
  const updated = page.waitForResponse(response => response.url().includes("/user-overview"));
  await control(request, "events", { type: "user.message", prefix: "New while dragging" });
  await expect(page.locator("#events")).toContainText("New while dragging");
  await updated;
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "100");
  expect(await page.locator(".overview-marker").evaluateAll(nodes => nodes.map(node => node.style.top))).toEqual(positions);
  await track.dispatchEvent("pointercancel", { pointerId: 1 });
  await page.mouse.up();
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "101");
});

test("late navigation metadata cannot retarget another session", async ({ page, request }) => {
  await login(page, request);
  let release;
  await page.route("**/user-window?**", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });

  try {
    await openRange(page);
    await expect.poll(() => typeof release).toBe("function");
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    release(); release = undefined;
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
    await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "0");
    await expect(page.locator("#user-index-panel")).toBeHidden();
    await expect(page.locator("#user-message-preview")).toBeHidden();
  } finally { release?.(); }
});

test.describe("touch overview navigation", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("a captured touch drag previews without scrolling the page and commits one exact target", async ({ page, request }, info) => {
    await login(page, request, 300);
    const track = page.locator("#user-overview"), box = await track.boundingBox();
    const original = await page.locator("#events").evaluate(element => element.scrollTop);
    const cdp = await page.context().newCDPSession(page);
    let jumps = 0;
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/events") && url.searchParams.has("after")) jumps++;
    });
    try {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 15, y: box.y + box.height * .2 }] });
      for (let step = 1; step <= 8; step++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x + 15, y: box.y + box.height * (.2 + step * .0625) }] });
      }
      await page.evaluate(() => new Promise(requestAnimationFrame));
      const ordinal = Number(await track.getAttribute("aria-valuenow"));
      expect(jumps).toBe(0);
      expect(await page.evaluate(() => scrollY)).toBe(0);
      expect(await page.locator("#events").evaluate(element => element.scrollTop)).toBe(original);
      await page.screenshot({ path: info.outputPath("touch-overview-preview.png"), animations: "disabled" });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect(page.locator(".event.user.user-anchor-active")).toContainText(`User request ${String(ordinal - 1).padStart(4, "0")}`);
      expect(jumps).toBe(1);
    } finally { await cdp.detach(); }
  });
});
