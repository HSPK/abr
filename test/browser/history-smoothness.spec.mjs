import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openUserIndex } from "./panels.mjs";

async function seed(request, data) {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
}
async function connect(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "500");
  await page.evaluate(async () => { await document.fonts.ready; });
}
async function nearOlderEdge(page) {
  const viewport = page.locator("#events");
  await viewport.hover();
  // WebKit scales large wheel deltas; establish scroll intent before positioning the reading window.
  await page.mouse.wheel(0, -1);
  await viewport.evaluate((element) => { element.scrollTop = element.clientHeight * 2; });
}

test("slow history is prefetched before the edge without shifting the visible message or composer", async ({ page, request }, info) => {
  await seed(request, { smoothHistory: 2500, longMessages: true });
  let release, requestedTop;
  await page.route("**/events?**", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("before") || release) { await route.continue(); return; }
    requestedTop = await page.locator("#events").evaluate((element) => element.scrollTop);
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await connect(page);
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-users", "125");
    await nearOlderEdge(page);
    await expect.poll(() => typeof release).toBe("function");
    expect(requestedTop).toBeGreaterThan(500);
    await expect(page.locator("#history-footer")).toBeHidden();
    await page.waitForTimeout(350);
    await page.evaluate(() => {
      const viewport = document.querySelector("#events");
      const top = viewport.getBoundingClientRect().top;
      const element = [...viewport.querySelectorAll("[data-entry-key]")].find((item) => item.getBoundingClientRect().bottom > top + 1);
      const key = element.dataset.entryKey;
      const offset = element.getBoundingClientRect().top;
      const composer = document.querySelector("#message-form").getBoundingClientRect().top;
      window.historyMotion = { watching: true, shift: 0, composerShift: 0 };
      const sample = () => {
        const current = document.querySelector(`[data-entry-key="${CSS.escape(key)}"]`);
        window.historyMotion.shift = Math.max(window.historyMotion.shift, current ? Math.abs(current.getBoundingClientRect().top - offset) : Infinity);
        window.historyMotion.composerShift = Math.max(window.historyMotion.composerShift, Math.abs(document.querySelector("#message-form").getBoundingClientRect().top - composer));
        if (window.historyMotion.watching) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    release();
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "1000");
    await page.waitForTimeout(180);
    const motion = await page.evaluate(() => { window.historyMotion.watching = false; return window.historyMotion; });
    expect(motion.shift).toBeLessThan(2);
    expect(motion.composerShift).toBe(0);
    await writeFile(info.outputPath("history-motion.json"), JSON.stringify({ requestedTop, delayMs: 350, ...motion }, null, 2));
  } finally { release?.(); }
});

test("thousands of compact events remain cached while rendered messages and frames stay bounded", async ({ page, request }, info) => {
  test.setTimeout(90000);
  await seed(request, { smoothHistory: 2500 });
  const started = Date.now();
  await connect(page);
  const openMs = Date.now() - started;
  await expect(page.locator("#user-message-markers")).toHaveAttribute("data-total-items", "2500");
  for (let index = 0; index < 8; index++) {
    const before = Number(await page.locator("#events").getAttribute("data-buffered-events"));
    await nearOlderEdge(page);
    await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-buffered-events"))).toBeGreaterThan(before);
  }
  const metrics = await page.locator("#events").evaluate(async (element) => {
    const durations = [];
    for (let index = 0; index < 50; index++) {
      const start = performance.now();
      element.scrollTop = element.scrollHeight * (.25 + (index % 5) * .1);
      await new Promise(requestAnimationFrame);
      durations.push(performance.now() - start);
    }
    durations.sort((a, b) => a - b);
    return {
      bufferedEvents: Number(element.dataset.bufferedEvents), bufferedUsers: Number(element.dataset.bufferedUsers),
      estimatedBufferBytes: Number(element.dataset.bufferBytes), mounted: Number(element.dataset.renderedItems),
      cachedPages: Number(element.dataset.cachedPages), frameP95Ms: durations[Math.floor(durations.length * .95)],
    };
  });
  expect(metrics.bufferedEvents).toBeGreaterThanOrEqual(4500);
  expect(metrics.bufferedUsers).toBeGreaterThanOrEqual(1125);
  expect(metrics.estimatedBufferBytes).toBeLessThanOrEqual(24 * 1024 * 1024);
  expect(metrics.mounted).toBeLessThanOrEqual(100);
  expect(metrics.frameP95Ms).toBeLessThan(50);
  expect(openMs).toBeLessThan(3000);
  await writeFile(info.outputPath("history-cache-performance.json"), JSON.stringify({ openMs, ...metrics }, null, 2));
});

test("revisiting an older user message reuses its cached page", async ({ page, request }) => {
  await seed(request, { smoothHistory: 2500 });
  const reads = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/events") && url.searchParams.has("after")) reads.push(url.href);
  });
  await connect(page);
  await expect(page.locator("#user-message-markers")).toHaveAttribute("data-total-items", "2500");
  const first = page.getByRole("button", { name: /Jump to user message: User request 0000/ });
  await openUserIndex(page);
  await page.locator("#user-message-markers").evaluate((element) => { element.scrollTop = 0; });
  await first.click();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 0000");
  await openUserIndex(page);
  await page.locator("#user-message-markers").evaluate((element) => { element.scrollTop = element.scrollHeight / 2; });
  await expect(first).toHaveCount(0);
  await page.locator(".message-marker").first().click();
  await expect(page.locator(".user-anchor-active")).not.toContainText("User request 0000");
  const count = reads.length;
  expect(count).toBeGreaterThanOrEqual(2);
  await openUserIndex(page);
  await page.locator("#user-message-markers").evaluate((element) => { element.scrollTop = 0; });
  await first.click();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 0000");
  expect(reads).toHaveLength(count);
});

test("user-index navigation is retained when the first history response is still pending", async ({ page, request }) => {
  await seed(request, { smoothHistory: 1200 });
  let release;
  await page.route("**/events?**", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("tail")) { await route.continue(); return; }
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator("#user-message-markers")).toHaveAttribute("data-total-items", "1200");
    await openUserIndex(page);
    await page.locator("#user-message-markers").evaluate((element) => { element.scrollTop = 0; });
    await page.getByRole("button", { name: /Jump to user message: User request 0000/ }).click();
    await expect(page.locator(".user-anchor-active")).toContainText("User request 0000");
    await expect(page.locator('.message-marker[aria-current="location"]')).toHaveAttribute("aria-label", /User request 0000/);
    release();
    await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator(".user-anchor-active")).toContainText("User request 0000");
  } finally { release?.(); }
});

for (const width of [1440, 390]) {
  test(`initial loading is centered and jumps report progress outside the timeline at ${width}px`, async ({ page, request }, info) => {
    await seed(request, { navigation: true });
    await page.setViewportSize({ width, height: 900 });
    let releaseTail, releaseJump, jumpLimit;
    await page.route("**/events?**", async (route) => {
      const url = new URL(route.request().url());
      const response = await route.fetch();
      if (url.searchParams.has("tail")) await new Promise((resolve) => { releaseTail = resolve; });
      else if (url.searchParams.has("after") && !releaseJump) {
        jumpLimit = Number(url.searchParams.get("limit"));
        await new Promise((resolve) => { releaseJump = resolve; });
      }
      await route.fulfill({ response });
    });
    const centered = (selector) => page.locator(selector).evaluate((element) => {
      const viewport = document.querySelector("#events").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element.querySelector("span") ?? element);
      const text = range.getBoundingClientRect();
      return { x: Math.abs(text.x + text.width / 2 - viewport.x - viewport.width / 2),
        y: Math.abs(text.y + text.height / 2 - viewport.y - viewport.height / 2) };
    });
    try {
      await page.goto("/");
      await page.locator("#token").fill(TEST_TOKEN);
      await page.locator("#connect").click();
      await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
      await expect.poll(() => typeof releaseTail).toBe("function");
      await expect(page.locator("#history-empty")).toHaveText("Loading conversation…");
      const initial = await centered("#history-empty");
      expect(initial.x).toBeLessThan(2);
      expect(initial.y).toBeLessThan(2);
      await page.screenshot({ path: info.outputPath("centered-conversation-loading.png") });
      releaseTail();
      await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "500");
      await expect(page.locator("#history-empty")).toBeHidden();
      await expect(page.locator(".message-marker")).toHaveCount(3);
      const before = await page.locator("#message-form").boundingBox();
      const clicked = await page.getByRole("button", { name: /Jump to user message: User request 1/ }).evaluate((button) => {
        const start = performance.now();
        button.click();
        return { elapsed: performance.now() - start, selected: button.getAttribute("aria-current"),
          busy: document.querySelector("#events").getAttribute("aria-busy"), loading: !document.querySelector("#history-loading").hidden };
      });
      expect(clicked.elapsed).toBeLessThan(100);
      expect(clicked.selected).toBe("location");
      expect(clicked.busy).toBe("true");
      expect(clicked.loading).toBe(true);
      await expect.poll(() => typeof releaseJump).toBe("function");
      expect(jumpLimit).toBe(80);
      await expect(page.locator(".conversation-heading #history-loading")).toBeVisible();
      const loading = await page.locator("#history-loading").boundingBox();
      const timeline = await page.locator("#events").boundingBox();
      expect(loading.y + loading.height).toBeLessThanOrEqual(timeline.y);
      expect(await page.locator("#message-form").boundingBox()).toEqual(before);
      await page.screenshot({ path: info.outputPath("centered-message-jump.png") });
      releaseJump();
      await expect(page.locator(".user-anchor-active")).toContainText("User request 1");
      await expect(page.locator("#history-loading")).toBeHidden();
      const offset = await page.locator(".user-anchor-active").evaluate((element) =>
        element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
      expect(Math.abs(offset)).toBeLessThan(2);
      await writeFile(info.outputPath("navigation-response.json"), JSON.stringify({ width, feedbackMs: clicked.elapsed, jumpPageSize: jumpLimit, initialCenter: initial, jumpCenter: loading, targetOffset: offset }, null, 2));
    } finally { releaseTail?.(); releaseJump?.(); }
  });
}

test("a second message jump supersedes pending feedback and ignores the first response", async ({ page, request }) => {
  await seed(request, { navigation: true });
  const releases = [];
  await page.route("**/events?**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("limit") !== "80") { await route.continue(); return; }
    const response = await route.fetch();
    await new Promise((resolve) => releases.push(resolve));
    await route.fulfill({ response });
  });
  try {
    await connect(page);
    await page.getByRole("button", { name: /Jump to user message: User request 1/ }).click();
    await expect.poll(() => releases.length).toBe(1);
    await page.getByRole("button", { name: /Jump to user message: User request 2/ }).click();
    await expect.poll(() => releases.length).toBe(2);
    await expect(page.locator('.message-marker[aria-current="location"]')).toHaveAttribute("aria-label", /User request 2/);
    releases[0]();
    await expect(page.locator("#history-loading")).toBeVisible();
    releases[1]();
    await expect(page.locator(".user-anchor-active")).toContainText("User request 2");
    await expect(page.locator("#history-loading")).toBeHidden();
  } finally { for (const release of releases) release(); }
});

test("jumping inside the reading window does not rebuild the timeline or refetch its history", async ({ page, request }, info) => {
  await seed(request, { smoothHistory: 2500 });
  await connect(page);
  let reads = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname.endsWith("/events")) reads++; });
  await page.evaluate(async () => {
    const { VirtualList } = await import("/test-harness.js");
    const rebuild = VirtualList.prototype.rebuild;
    window.jumpRebuilds = 0;
    VirtualList.prototype.rebuild = function (...args) {
      if (this.viewport.id === "events") window.jumpRebuilds++;
      return rebuild.apply(this, args);
    };
  });
  const marker = page.locator(".message-marker").last();
  const responseMs = await marker.evaluate((button) => {
    const started = performance.now();
    button.click();
    return performance.now() - started;
  });
  await expect(page.locator(".user-anchor-active")).toContainText("User request 2499");
  expect(responseMs).toBeLessThan(100);
  expect(reads).toBe(0);
  expect(await page.evaluate(() => window.jumpRebuilds)).toBe(0);
  await writeFile(info.outputPath("cached-jump-response.json"), JSON.stringify({ responseMs, historyReads: reads, timelineRebuilds: await page.evaluate(() => window.jumpRebuilds) }, null, 2));
});

test("returning from old history to a user in the live cache needs no new history request", async ({ page, request }) => {
  await seed(request, { navigation: true });
  await connect(page);
  await page.getByRole("button", { name: /Jump to user message: User request 1/ }).click();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 1");
  let reads = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname.endsWith("/events")) reads++; });
  await page.getByRole("button", { name: /Jump to user message: User request 3/ }).click();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 3");
  await expect(page.locator("#history-loading")).toBeHidden();
  expect(reads).toBe(0);
});

test("fast scrolling prefetches beyond the normal three-screen threshold", async ({ page, request }) => {
  await seed(request, { smoothHistory: 2500 });
  let release, requestedDistance, reads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/events") && url.searchParams.has("before")) reads++;
  });
  await page.route("**/events?**", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("before") || release) { await route.continue(); return; }
    requestedDistance = await page.locator("#events").evaluate((element) => element.scrollTop / element.clientHeight);
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await connect(page);
    await page.locator("#events").evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
      element.scrollTop = element.clientHeight * 6;
    });
    await expect.poll(() => typeof release).toBe("function");
    expect(requestedDistance).toBeGreaterThan(3);
    await expect(page.locator("#history-loading")).toBeHidden();
    const response = page.waitForResponse((response) => response.url().includes("/events?before="));
    release();
    await response;
    await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "500");
    await page.locator("#events").evaluate((element) => { element.scrollTop = 0; });
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "1000");
    await expect(page.locator("#history-loading")).toBeHidden();
    expect(reads).toBe(1);
  } finally { release?.(); }
});

test("a failed early jump restores the live window and remains explicitly retryable", async ({ page, request }) => {
  await seed(request, { navigation: true });
  let releaseTail, rejectJump, rejected = false;
  await page.route("**/events?**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("tail")) {
      const response = await route.fetch();
      await new Promise((resolve) => { releaseTail = resolve; });
      await route.fulfill({ response });
    } else if (url.searchParams.get("limit") === "80" && !rejected) {
      rejected = true;
      await new Promise((resolve) => { rejectJump = resolve; });
      await route.fulfill({ status: 503, json: { error: "Fixture history unavailable" } });
    } else await route.continue();
  });
  try {
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect.poll(() => typeof releaseTail).toBe("function");
    await page.getByRole("button", { name: /Jump to user message: User request 1/ }).click();
    await expect.poll(() => typeof rejectJump).toBe("function");
    const tailResponse = page.waitForResponse((response) => new URL(response.url()).searchParams.has("tail") && response.url().includes("/events?"));
    releaseTail();
    await tailResponse;
    rejectJump();
    await expect(page.locator("#action-error")).toBeVisible();
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "500");
    await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
    await page.getByRole("button", { name: /Jump to user message: User request 1/ }).click();
    await expect(page.locator(".user-anchor-active")).toContainText("User request 1");
    await expect(page.locator("#history-loading")).toBeHidden();
  } finally { releaseTail?.(); rejectJump?.(); }
});

for (const width of [1440, 390]) {
  test(`current user marker extends left without moving neighboring markers at ${width}px`, async ({ page, request }, info) => {
    await seed(request, { navigation: true });
    await page.setViewportSize({ width, height: 900 });
    await connect(page);
    const markers = page.locator(".message-marker");
    const current = page.locator('.message-marker[aria-current="location"]');
    await expect(current).toHaveAttribute("aria-label", /User request 3/);
    const positions = await markers.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().top));
    await page.getByRole("button", { name: /Jump to user message: User request 1/ }).click();
    await expect(current).toHaveAttribute("aria-label", /User request 1/);
    expect(await markers.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().top))).toEqual(positions);
    await expect(current).toHaveCount(1);
    await expect(page.locator("#events")).toHaveCSS("scrollbar-width", "none");
    await expect.poll(() => current.evaluate((element) => getComputedStyle(element, "::before").left)).toBe("8px");
    const widths = await markers.evaluateAll((items) => items.map((item) => ({
      current: item.hasAttribute("aria-current"), left: parseFloat(getComputedStyle(item, "::before").left),
      right: parseFloat(getComputedStyle(item, "::before").right), height: item.getBoundingClientRect().height,
    })));
    expect(widths.find((item) => item.current).left).toBeLessThan(widths.find((item) => !item.current).left);
    expect(new Set(widths.map((item) => item.right)).size).toBe(1);
    expect(new Set(widths.map((item) => item.height)).size).toBe(1);
    await page.locator("#events").hover();
    for (let step = 0; step < 20 && (await current.getAttribute("aria-label")).includes("User request 1"); step++) {
      await page.mouse.wheel(0, 100000);
      await page.waitForTimeout(50);
    }
    await expect(current).not.toHaveAttribute("aria-label", /User request 1/);
    await page.locator("#events").focus();
    await page.keyboard.press("End");
    await expect(current).toHaveAttribute("aria-label", /User request 3/);
    await expect.poll(() => current.evaluate((element) => getComputedStyle(element, "::before").left)).toBe("8px");
    await page.screenshot({ path: info.outputPath("current-message-marker.png") });
  });
}
