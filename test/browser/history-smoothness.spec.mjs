import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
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
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "80");
  await page.evaluate(async () => { await document.fonts.ready; });
}
async function nearOlderEdge(page) {
  const viewport = page.locator("#events");
  await viewport.hover();
  // WebKit scales large wheel deltas; establish scroll intent before positioning the reading window.
  await page.mouse.wheel(0, -1);
  await page.waitForTimeout(200);
  await viewport.evaluate((element) => { element.scrollTop = element.clientHeight * 1.5 - element.scrollHeight; });
}

for (const width of [1440, 390]) test.describe(`upward reading at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: width === 390, isMobile: width === 390 });
  test("fast scrolling through 10,000 events keeps the reading line and a steady frame cadence", async ({ page, request, browserName }, info) => {
    test.setTimeout(60000);
    await seed(request, { smoothHistory: 2500, longMessages: true });
    await connect(page);
    const viewport = page.locator("#events");
    await expect(viewport).toContainText("End 2499.");
    await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "2500");
    const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
    await cdp?.send("Performance.enable");
    const counters = async () => Object.fromEntries((await cdp?.send("Performance.getMetrics"))?.metrics.map(m => [m.name, m.value]) ?? []);
    const initial = await counters();
    const metrics = await viewport.evaluate(async (el, touch) => {
      const frame = () => new Promise(requestAnimationFrame);
      await frame(); await frame();
      const bounds = el.getBoundingClientRect(), x = bounds.left + bounds.width * .4, y = bounds.top + bounds.height * .5;
      const times = [];
      let maxShift = 0, gaps = 0, lost = 0, distance = 0, mounted = 0, stalls = 0;
      const changes = [];
      const point = clientY => new Touch({ identifier: 1, target: el, clientX: x, clientY });
      for (const delta of [-160, 160, -240, 240]) {
        let time = await frame();
        if (touch) {
          el.dispatchEvent(new TouchEvent("touchstart", { touches: [point(y)] }));
          el.dispatchEvent(new TouchEvent("touchmove", { touches: [point(y - delta)] }));
        }
        for (let i = 0; i < (delta < 0 ? 120 : 60); i++) {
          const row = document.elementFromPoint(x, y)?.closest(".virtual-item");
          if (!row || !el.contains(row)) gaps++;
          const before = row?.getBoundingClientRect().top;
          if (!touch) el.dispatchEvent(new WheelEvent("wheel", { deltaY: delta }));
          const start = el.scrollTop;
          el.scrollTop += delta;
          const movement = el.scrollTop - start;
          distance += Math.abs(movement);
          if (!movement) stalls++;
          const now = await frame();
          times.push(now - time);
          time = now;
          mounted = Math.max(mounted, Number(el.dataset.renderedItems));
          if (row && !row.isConnected) lost++;
          if (row?.isConnected) {
            const shift = Math.abs(row.getBoundingClientRect().top - before + movement);
            maxShift = Math.max(maxShift, shift);
            if (shift > 2 && changes.length < 5) changes.push({ frame: times.length, delta, movement, shift });
          }
        }
        const center = document.elementFromPoint(x, y)?.closest(".virtual-item");
        const top = center?.getBoundingClientRect().top;
        if (touch) el.dispatchEvent(new TouchEvent("touchend", { touches: [] }));
        for (let i = 0; i < 18; i++) {
          await frame();
          if (!center?.isConnected) lost++;
          else maxShift = Math.max(maxShift, Math.abs(center.getBoundingClientRect().top - top));
        }
      }
      const fps = 1000 * times.length / times.reduce((a, b) => a + b, 0);
      times.sort((a, b) => a - b);
      return { fps, frames: times.length, p95: times[Math.ceil(times.length * .95) - 1], worst: times.at(-1),
        slowFrames: times.filter(t => t > 25).length, distance, mounted, maxShift, gaps, lost, stalls,
        buffered: Number(el.dataset.bufferedEvents), changes };
    }, width === 390);
    const final = await counters();
    await cdp?.detach();
    const work = Object.fromEntries(["LayoutCount", "RecalcStyleCount", "ScriptDuration", "LayoutDuration", "TaskDuration"]
      .filter(name => name in final).map(name => [name, final[name] - initial[name]]));
    await writeFile(info.outputPath("scroll-stress.json"), JSON.stringify({ ...metrics, work }, null, 2));
    await page.screenshot({ path: info.outputPath("scroll-stress.png"), fullPage: true });
    expect(metrics.buffered).toBeGreaterThan(80);
    expect(metrics.mounted).toBeLessThan(100);
    expect(metrics.gaps + metrics.lost + metrics.stalls).toBe(0);
    expect(metrics.maxShift).toBeLessThan(2);
    expect(metrics.p95).toBeLessThan(34);
    expect(metrics.fps).toBeGreaterThan(50);
  });

  test("a long reply entering at the top does not push the next question away when its full body arrives", async ({ page, request }, info) => {
    await seed(request, { smoothHistory: 120, longMessages: true });
    const gate = Promise.withResolvers(), pending = Promise.withResolvers();
    await page.route("**/events/*", async route => {
      const response = await route.fetch();
      if ((await response.json()).event?.data.content?.startsWith("## Response 0112")) {
        pending.resolve();
        await gate.promise;
      }
      await route.fulfill({ response });
    });
    try {
      await connect(page);
      const viewport = page.locator("#events");
      const question = viewport.locator(".event.user").filter({ hasText: "User request 0113" });
      const reply = viewport.locator(".markdown").filter({ hasText: "Response 0112" });
      await expect(viewport).toContainText("End 0119.");
      await viewport.evaluate(async (el, touch) => {
        const frame = () => new Promise(requestAnimationFrame);
        const point = clientY => new Touch({ identifier: 1, target: el, clientX: 160, clientY });
        if (touch) {
          el.dispatchEvent(new TouchEvent("touchstart", { touches: [point(200)] }));
          el.dispatchEvent(new TouchEvent("touchmove", { touches: [point(300)] }));
        }
        for (let step = 0; step < 100; step++) {
          const row = [...el.querySelectorAll(".event.user")].find(node => node.textContent.includes("User request 0113"));
          const distance = row ? el.getBoundingClientRect().top + 72 - row.getBoundingClientRect().top : Infinity;
          if (Math.abs(distance) < 1) return;
          if (!touch) el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
          el.scrollTop -= Math.min(100, distance);
          await frame(); await frame();
        }
        throw new Error("Question never reached the reading line");
      }, width === 390);
      await pending.promise;
      await expect(question).toBeInViewport();
      await expect(reply).not.toContainText("End 0112.");
      await page.screenshot({ path: info.outputPath("before-body.png"), fullPage: true });
      await question.evaluate(node => {
        const top = node.getBoundingClientRect().top;
        window.readingShift = 0;
        const measure = () => {
          window.readingShift = Math.max(window.readingShift, Math.abs(node.getBoundingClientRect().top - top));
          window.readingFrame = requestAnimationFrame(measure);
        };
        measure();
      });
      gate.resolve();
      await viewport.evaluate((el, touch) => {
        if (touch) el.dispatchEvent(new TouchEvent("touchend", { touches: [] }));
        el.dispatchEvent(new Event("scrollend"));
      }, width === 390);
      await expect(reply).toContainText("End 0112.");
      await page.screenshot({ path: info.outputPath("after-body.png"), fullPage: true });
      const shift = await page.evaluate(() => {
        cancelAnimationFrame(window.readingFrame);
        return window.readingShift;
      });
      await info.attach("maximum-shift-px", { body: String(shift), contentType: "text/plain" });
      expect(shift).toBeLessThan(2);
    } finally { gate.resolve(); }
  });
});

for (const width of [1440, 390]) test(`sending keeps loaded history beyond the small live cache at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await seed(request, { smoothHistory: 120, longMessages: true });
  await connect(page);
  await nearOlderEdge(page);
  await page.mouse.wheel(0, -3000);
  await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-buffered-events"))).toBeGreaterThan(80);
  await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
  const before = await page.locator("#events").evaluate(element => ({
    events: Number(element.dataset.bufferedEvents), oldest: element.dataset.oldestSequence,
  }));
  let release, submitted;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/commands", async route => {
    submitted = route.request().postDataJSON();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.locator("#message").fill("Keep the history that was already loaded.");
    await page.locator("#message").press("Enter");
    await expect.poll(() => submitted?.sessionId).toBe(PAYMENTS);
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", String(before.events));
    await expect(page.locator("#events")).toHaveAttribute("data-oldest-sequence", before.oldest);
    await expect(page.locator("#events")).toContainText("Keep the history that was already loaded.");
    await expect(page.locator("#events")).toContainText("Response 0119");
    await expect(page.locator("#events")).toHaveJSProperty("scrollTop", 0);
    await expect(page.getByRole("button", { name: "Jump to latest messages" })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("sent-with-history.png"), animations: "disabled" });
    release();
    await openUserIndex(page);
    await page.locator("#user-index-search").fill("User request 0099");
    await page.getByRole("button", { name: /Jump to user message: User request 0099/ }).click();
    await expect(page.locator("#events")).toContainText("Response 0099");
    expect(await page.locator("#events").getAttribute("data-oldest-sequence")).toBe(before.oldest);
    await page.screenshot({ path: info.outputPath("earlier-history-retained.png"), animations: "disabled" });
  } finally { release(); }
});

test("slow history is prefetched before the edge without shifting the visible message or composer", async ({ page, request }, info) => {
  await seed(request, { smoothHistory: 2500, longMessages: true });
  let release, requestedTop;
  await page.route("**/events?**", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("before") || release) { await route.continue(); return; }
    requestedTop = await page.locator("#events").evaluate((element) => element.scrollHeight - element.clientHeight + element.scrollTop);
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await connect(page);
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-users", "20");
    await nearOlderEdge(page);
    await expect.poll(() => typeof release).toBe("function");
    expect(requestedTop).toBeGreaterThan(240);
    await expect(page.locator("#history-footer")).toBeHidden();
    await page.waitForTimeout(350);
    await expect(page.locator(".history-edge-loading")).toBeHidden();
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
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "160");
    await page.waitForTimeout(180);
    const motion = await page.evaluate(() => { window.historyMotion.watching = false; return window.historyMotion; });
    expect(motion.shift).toBeLessThan(2);
    expect(motion.composerShift).toBe(0);
    await writeFile(info.outputPath("history-motion.json"), JSON.stringify({ requestedTop, delayMs: 350, ...motion }, null, 2));
  } finally { release?.(); }
});

test("a delayed earlier page stays scrollable without lifting the finger at the old edge", async ({ page, request }) => {
  await seed(request, { smoothHistory: 120, longMessages: true });
  const gate = Promise.withResolvers(), requested = Promise.withResolvers();
  await page.route("**/events?before=*", async route => {
    requested.resolve();
    await gate.promise;
    await route.continue();
  });
  const viewport = page.locator("#events");
  try {
    await connect(page);
    await viewport.evaluate(el => {
      el.dispatchEvent(new TouchEvent("touchstart", { touches: [new Touch({ identifier: 1, target: el, clientY: 100 })] }));
      el.dispatchEvent(new TouchEvent("touchmove", { touches: [new Touch({ identifier: 1, target: el, clientY: 140 })] }));
      el.scrollTop = -el.scrollHeight;
    });
    await requested.promise;
    const snapshot = () => viewport.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      const line = [...el.querySelectorAll(".event .markdown, .event .event-content")].find(node => node.getBoundingClientRect().bottom > top + 1);
      return { key: line.closest(".event").dataset.entryKey, y: line.getBoundingClientRect().top - top };
    });
    const before = await snapshot();
    await expect(page.locator(".history-edge-loading")).toHaveCSS("opacity", "1");
    gate.resolve();
    await expect.poll(() => viewport.evaluate(el => el.scrollHeight - el.clientHeight + el.scrollTop)).toBeGreaterThan(64);
    const after = await snapshot();
    expect(after.key).toBe(before.key);
    expect(Math.abs(after.y - before.y)).toBeLessThan(2);
    const delta = await viewport.evaluate(el => {
      const top = el.scrollTop;
      el.scrollTop -= 64;
      return el.scrollTop - top;
    });
    expect(delta).toBe(-64);
    await viewport.evaluate(el => el.dispatchEvent(new TouchEvent("touchend", { touches: [] })));
    const line = viewport.locator(`[data-entry-key="${before.key}"]`).locator(":scope > .markdown, :scope > .event-content");
    const settled = await line.evaluate(async node => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return node.getBoundingClientRect().top - node.closest("#events").getBoundingClientRect().top;
    });
    expect(Math.abs(settled - before.y - 64)).toBeLessThan(2);
  } finally {
    gate.resolve();
  }
});

test("scroll diagnostics separate slow reads, edge stalls and idle line movement across pages", async ({ page, request }, info) => {
  await seed(request, { smoothHistory: 160, longMessages: true });
  await connect(page);
  const viewport = page.locator("#events");
  await page.evaluate(() => window.ergaScrollDiagnostics.start());
  const delays = [240, 320, 400];
  let requests = 0;
  await page.route("**/events?before=*", async route => {
    const delay = delays[requests++];
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    await route.continue();
  });
  for (const [index] of delays.entries()) {
    const before = await viewport.getAttribute("data-oldest-sequence");
    await viewport.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
      el.scrollTop = -el.scrollHeight;
    });
    await expect.poll(() => requests).toBe(index + 1);
    await expect(viewport).not.toHaveAttribute("data-oldest-sequence", before);
    await page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); });
  }
  const report = await page.evaluate(() => window.ergaScrollDiagnostics.stop());
  await writeFile(info.outputPath("scroll-diagnostics.json"), JSON.stringify(report, null, 2));
  expect(report.displayedPages).toBe(delays.length);
  for (const [i, p] of report.pages.entries()) {
    expect(p.phase).toBe("displayed");
    expect(p.readMs).toBeGreaterThanOrEqual(delays[i] - 5);
    expect(p.edgeReachedAtMs).not.toBeNull();
    expect(p.edgeWaitMs).toBeGreaterThan(0);
    expect(p.readyAtMs).toBeGreaterThan(p.requestedAtMs);
    expect(p.applyAtMs).toBeGreaterThanOrEqual(p.readyAtMs);
    expect(p.displayedAtMs).toBeGreaterThanOrEqual(p.applyAtMs);
    expect(p.anchorLost).toBe(false);
    expect(p.maxIdleShiftPx).not.toBeNull();
    expect(p.maxIdleShiftPx).toBeLessThan(2);
  }
  expect(report.edgeWaitP95Ms).toBe(Math.max(...report.pages.map(p => p.edgeWaitMs)));
});

test("scroll diagnostics link a cached prefetch to its display without counting a gesture as drift", async ({ page, request }) => {
  await seed(request, { smoothHistory: 160, longMessages: true });
  await connect(page);
  const viewport = page.locator("#events"), gate = Promise.withResolvers();
  let reads = 0;
  await page.route("**/events?before=*", async route => {
    reads++;
    await gate.promise;
    await route.continue();
  });
  try {
    await page.evaluate(() => window.ergaScrollDiagnostics.start());
    await nearOlderEdge(page);
    await expect.poll(() => reads).toBe(1);
    await viewport.evaluate(el => { el.scrollTop = el.clientHeight * 4 - el.scrollHeight; });
    const received = page.waitForResponse(response => response.url().includes("/events?before="));
    gate.resolve();
    await received;
    await expect(viewport).toHaveAttribute("aria-busy", "false");
    await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
    await expect(viewport).toHaveAttribute("data-buffered-events", "80");
    await viewport.evaluate(el => {
      el.dispatchEvent(new TouchEvent("touchstart", { touches: [new Touch({ identifier: 1, target: el, clientY: 100 })] }));
      el.scrollTop = el.clientHeight * 1.5 - el.scrollHeight;
    });
    await expect(viewport).toHaveAttribute("data-buffered-events", "160");
    await page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); });
    const report = await page.evaluate(() => window.ergaScrollDiagnostics.stop());
    expect(reads).toBe(1);
    expect(report.pages).toHaveLength(1);
    expect(report.pages[0]).toMatchObject({ phase: "displayed", usedCache: true, edgeWaitMs: 0, maxIdleShiftPx: null });
    expect(report.pages[0].readMs).toBeGreaterThan(0);
  } finally { gate.resolve(); }
});

test("scroll diagnostics report a known layout shift while the reader is stationary", async ({ page, request }) => {
  await seed(request, { smoothHistory: 120, longMessages: true });
  await connect(page);
  const gate = Promise.withResolvers();
  await page.route("**/events?before=*", async route => { await gate.promise; await route.continue(); });
  try {
    await page.evaluate(() => window.ergaScrollDiagnostics.start());
    const reading = page.waitForRequest(request => request.url().includes("/events?before="));
    await nearOlderEdge(page);
    await reading;
    await page.waitForTimeout(200);
    await page.locator("#events").evaluate(el => {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        el.querySelector(".virtual-rows").style.transform = "translateY(12px)";
      });
      observer.observe(el, { attributes: true, attributeFilter: ["data-oldest-sequence"] });
    });
    gate.resolve();
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "160");
    await page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); });
    const report = await page.evaluate(() => window.ergaScrollDiagnostics.stop());
    expect(report.pages[0].maxIdleShiftPx).toBeCloseTo(12, 0);
  } finally { gate.resolve(); }
});

test("scroll diagnostics explain a missed prefetch even when no page is requested", async ({ page, request }) => {
  await seed(request, { smoothHistory: 160, longMessages: true });
  await connect(page);
  await page.evaluate(() => window.ergaScrollDiagnostics.start());
  const report = await page.locator("#events").evaluate(async el => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    el.scrollTop = el.clientHeight * 9 - el.scrollHeight;
    for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
    return window.ergaScrollDiagnostics.stop();
  });
  expect(report.pages).toHaveLength(0);
  expect(report.edgeWaitP95Ms).toBeNull();
  expect(report.prefetchChecks).toBeGreaterThan(0);
  expect(report.closestPrefetchMiss.distancePx).toBeGreaterThan(report.closestPrefetchMiss.thresholdPx);
});

test("thousands of compact events remain cached while rendered messages and frames stay bounded", async ({ page, request }, info) => {
  test.setTimeout(90000);
  await seed(request, { smoothHistory: 2500 });
  const started = Date.now();
  await connect(page);
  const openMs = Date.now() - started;
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "2500");
  for (let index = 0; index < 60; index++) {
    const before = Number(await page.locator("#events").getAttribute("data-buffered-events"));
    if (before >= 4500) break;
    await nearOlderEdge(page);
    await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-buffered-events"))).toBeGreaterThan(before);
  }
  const metrics = await page.locator("#events").evaluate(async (element) => {
    const durations = [];
    for (let index = 0; index < 50; index++) {
      const start = performance.now();
      element.scrollTop = element.scrollHeight * (.25 + (index % 5) * .1) - (element.scrollHeight - element.clientHeight);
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
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "2500");
  const first = page.getByRole("button", { name: /Jump to user message: User request 0000/ });
  await openUserIndex(page);
  await page.locator("#user-index-search").fill("User request 0000");
  await first.click();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 0000");
  await openUserIndex(page);
  await page.locator("#user-index-search").fill("User request 1250");
  await expect(first).toHaveCount(0);
  await page.getByRole("button", { name: /Jump to user message: User request 1250/ }).click();
  await expect(page.locator(".user-anchor-active")).not.toContainText("User request 0000");
  const count = reads.length;
  expect(count).toBeGreaterThanOrEqual(2);
  await openUserIndex(page);
  await page.locator("#user-index-search").fill("User request 0000");
  await first.click();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 0000");
  expect(reads).toHaveLength(count);
});

test("user-index navigation supersedes a pending older history page", async ({ page, request }) => {
  await seed(request, { smoothHistory: 1200, longMessages: true });
  let release;
  await page.route("**/events?**", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("before") || release) { await route.continue(); return; }
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await connect(page);
    await nearOlderEdge(page);
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "1200");
    await openUserIndex(page);
    await page.locator("#user-index-search").fill("User request 0000");
    await page.getByRole("button", { name: /Jump to user message: User request 0000/ }).click();
    await expect(page.locator(".user-anchor-active")).toContainText("User request 0000");
    await expect(page.locator('.message-marker[aria-current="location"]')).toHaveAttribute("aria-label", /User request 0000/);
    release();
    await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator(".user-anchor-active")).toContainText("User request 0000");
  } finally { release?.(); }
});

for (const width of [1440, 390]) {
  test(`initial loading is centered and jumps keep the header clear at ${width}px`, async ({ page, request }, info) => {
    await seed(request, { navigation: true });
    await page.setViewportSize({ width, height: 900 });
    let releaseTail, releaseJump, jumpLimit;
    await page.route("**/bootstrap?**", async route => {
      const response = await route.fetch();
      await new Promise(resolve => { releaseTail = resolve; });
      await route.fulfill({ response });
    });
    await page.route("**/events?**", async (route) => {
      const url = new URL(route.request().url());
      const response = await route.fetch();
      if (url.searchParams.has("after") && !releaseJump) {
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
      const skeleton = getComputedStyle(element, "::before");
      const leading = skeleton.content === '""' ? parseFloat(skeleton.height) + parseFloat(skeleton.marginBottom) : 0;
      return { x: Math.abs(text.x + text.width / 2 - viewport.x - viewport.width / 2),
        y: Math.abs(text.y + text.height / 2 - leading / 2 - viewport.y - viewport.height / 2) };
    });
    try {
      await page.goto("/");
      await page.locator("#token").fill(TEST_TOKEN);
      await page.locator("#connect").click();
      await expandSessionProjects(page);
      await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
      await expect.poll(() => typeof releaseTail).toBe("function");
      await expect(page.locator("#history-empty")).toHaveText("Loading conversation…");
      const initial = await centered("#history-empty");
      expect(initial.x).toBeLessThan(2);
      expect(initial.y).toBeLessThan(2);
      await page.screenshot({ path: info.outputPath("centered-conversation-loading.png") });
      releaseTail();
      await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "80");
      await expect(page.locator("#history-empty")).toBeHidden();
      await openUserIndex(page);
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
      await expect(page.locator(".conversation-heading #history-loading")).toHaveCount(0);
      await expect(page.locator("#history-loading")).toHaveCSS("clip-path", "inset(50%)");
      expect(await page.locator("#message-form").boundingBox()).toEqual(before);
      await page.screenshot({ path: info.outputPath("centered-message-jump.png") });
      releaseJump();
      await expect(page.locator(".user-anchor-active")).toContainText("User request 1");
      await expect(page.locator("#history-loading")).toBeHidden();
      const offset = await page.locator(".user-anchor-active").evaluate((element) =>
        element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
      expect(Math.abs(offset - 12)).toBeLessThan(1);
      await writeFile(info.outputPath("navigation-response.json"), JSON.stringify({ width, feedbackMs: clicked.elapsed, jumpPageSize: jumpLimit, initialCenter: initial, targetOffset: offset }, null, 2));
    } finally { releaseTail?.(); releaseJump?.(); }
  });
}

test("a second message jump supersedes pending feedback and ignores the first response", async ({ page, request }) => {
  await seed(request, { navigation: true });
  const releases = [];
  await page.route("**/events?**", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has("after") || url.searchParams.get("limit") !== "80") { await route.continue(); return; }
    const response = await route.fetch();
    await new Promise((resolve) => releases.push(resolve));
    await route.fulfill({ response });
  });
  try {
    await connect(page);
    await openUserIndex(page);
    await page.getByRole("button", { name: /Jump to user message: User request 1/ }).click();
    await expect.poll(() => releases.length).toBe(1);
    await openUserIndex(page);
    await page.getByRole("button", { name: /Jump to user message: User request 2/ }).click();
    await expect.poll(() => releases.length).toBe(2);
    await expect(page.locator('.message-marker[aria-current="location"]')).toHaveAttribute("aria-label", /User request 2/);
    releases[0]();
    await expect(page.locator("#history-loading")).toHaveJSProperty("hidden", false);
    releases[1]();
    await expect(page.locator(".user-anchor-active")).toContainText("User request 2");
    await expect(page.locator("#history-loading")).toBeHidden();
  } finally { for (const release of releases) release(); }
});

test("jumping inside the reading window does not rebuild the timeline or refetch its history", async ({ page, request }, info) => {
  await seed(request, { smoothHistory: 2500 });
  await connect(page);
  await openUserIndex(page);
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
  await seed(request, { smoothHistory: 120 });
  await connect(page);
  await openUserIndex(page);
  await page.locator("#user-index-search").fill("User request 0000");
  await page.getByRole("button", { name: /Jump to user message: User request 0000/ }).click();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 0000");
  let reads = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname.endsWith("/events")) reads++; });
  await openUserIndex(page);
  await page.locator("#user-index-search").fill("User request 0119");
  await page.getByRole("button", { name: /Jump to user message: User request 0119/ }).click();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 0119");
  await expect(page.locator("#history-loading")).toBeHidden();
  expect(reads).toBe(0);
});

test("fast scrolling prefetches several screens ahead without merging until the page is needed", async ({ page, request }) => {
  await seed(request, { smoothHistory: 2500, longMessages: true });
  let release, requestedDistance, reads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/events") && url.searchParams.has("before")) reads++;
  });
  await page.route("**/events?**", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("before") || release) { await route.continue(); return; }
    requestedDistance = await page.locator("#events").evaluate((element) => (element.scrollHeight - element.clientHeight + element.scrollTop) / element.clientHeight);
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await connect(page);
    await page.locator("#events").hover();
    await page.mouse.wheel(0, -1);
    await page.waitForTimeout(300);
    await page.locator("#events").evaluate((element) => {
      element.scrollTop = element.clientHeight * 6 - element.scrollHeight;
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    });
    await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
    await page.locator("#events").evaluate(element => {
      element.scrollTop = element.clientHeight * 4.5 - element.scrollHeight;
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    });
    await expect.poll(() => typeof release).toBe("function");
    expect(requestedDistance).toBeGreaterThan(3);
    await expect(page.locator("#history-loading")).toBeHidden();
    const response = page.waitForResponse((response) => response.url().includes("/events?before="));
    release();
    await response;
    await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "80");
    await page.locator("#events").evaluate((element) => { element.scrollTop = element.clientHeight * 1.5 - element.scrollHeight; });
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "160");
    await expect(page.locator("#history-loading")).toBeHidden();
    expect(reads).toBe(1);
  } finally { release?.(); }
});

test("a failed message jump preserves the live window and remains explicitly retryable", async ({ page, request }) => {
  await seed(request, { navigation: true });
  let rejectJump, failures = 0;
  await page.route("**/events?**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("after") && url.searchParams.get("limit") === "80" && failures < 2) {
      if (++failures === 1) await new Promise((resolve) => { rejectJump = resolve; });
      await route.fulfill({ status: 503, json: { error: "Fixture history unavailable" } });
    } else await route.continue();
  });
  try {
    await connect(page);
    await openUserIndex(page);
    await page.getByRole("button", { name: /Jump to user message: User request 1/ }).click();
    await expect.poll(() => typeof rejectJump).toBe("function");
    rejectJump();
    await expect(page.locator("#action-error")).toBeVisible();
    expect(failures).toBe(2);
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "80");
    await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
    await openUserIndex(page);
    await page.getByRole("button", { name: /Jump to user message: User request 1/ }).click();
    await expect(page.locator(".user-anchor-active")).toContainText("User request 1");
    await expect(page.locator("#history-loading")).toBeHidden();
  } finally { rejectJump?.(); }
});

for (const width of [1440, 390]) {
  test(`current user marker stays distinct without changing question-row geometry at ${width}px`, async ({ page, request }, info) => {
    await seed(request, { navigation: true });
    await page.setViewportSize({ width, height: 900 });
    await connect(page);
    await openUserIndex(page);
    const markers = page.locator(".message-marker");
    const current = page.locator('.message-marker[aria-current="location"]');
    await expect(current).toHaveAttribute("aria-label", /User request 3/);
    await expect(markers).toHaveCount(3);
    for (const marker of await markers.all()) await expect(marker).toBeInViewport({ ratio: 1 });
    const positions = await markers.evaluateAll(items => items.map(item =>
      item.getBoundingClientRect().top - items[0].getBoundingClientRect().top));
    await page.getByRole("button", { name: /Jump to user message: User request 1/ }).click();
    await expect(current).toHaveAttribute("aria-label", /User request 1/);
    await openUserIndex(page);
    expect(await markers.evaluateAll(items => items.map(item =>
      item.getBoundingClientRect().top - items[0].getBoundingClientRect().top))).toEqual(positions);
    await expect(current).toHaveCount(1);
    await expect(page.locator("#events")).toHaveCSS("scrollbar-width", "none");
    const rows = await markers.evaluateAll((items) => items.map((item) => ({
      current: item.hasAttribute("aria-current"), background: getComputedStyle(item).backgroundColor,
      width: item.getBoundingClientRect().width, height: item.getBoundingClientRect().height,
      weight: getComputedStyle(item.querySelector(".marker-preview")).fontWeight,
    })));
    expect(rows.find(item => item.current).background).not.toBe(rows.find(item => !item.current).background);
    expect(new Set(rows.map(item => item.width)).size).toBe(1);
    expect(new Set(rows.map(item => item.height)).size).toBe(1);
    expect(new Set(rows.map(item => item.weight)).size).toBe(1);
    await page.locator("#user-index-close").click();
    await page.locator("#events").hover();
    for (let step = 0; step < 20 && (await current.getAttribute("aria-label")).includes("User request 1"); step++) {
      await page.mouse.wheel(0, 100000);
      await page.waitForTimeout(50);
    }
    await expect(current).not.toHaveAttribute("aria-label", /User request 1/);
    await page.locator("#events").focus();
    await page.keyboard.press("End");
    await expect(current).toHaveAttribute("aria-label", /User request 3/);
    await openUserIndex(page);
    await expect(page.locator('.overview-marker[data-current="true"]')).toHaveAttribute("data-start", "3");
    await page.screenshot({ path: info.outputPath("current-message-marker.png") });
  });
}
