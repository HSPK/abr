import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

async function open(page, request, data) {
  await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", /[1-9]/);
}

for (const follow of [true, false]) {
test(follow ? "explicitly returning to the live edge follows the final arriving tool row"
  : "forward prefetch preserves a reader who has not reached the live edge", async ({ page, request }) => {
  await open(page, request, { denseTools: 1200 });
  const viewport = page.locator("#events");
  await expect(viewport).toHaveAttribute("data-buffered-events", "2402");
  await viewport.locator(".tool-toggle").click();
  await viewport.press("End");
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -600 }));
    element.scrollTop -= 600;
  });
  for (let index = 0; index < 12; index++) {
    await request.post(`${CONTROL_URL}/events`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
      data: { type: "tool.execution_start", data: { toolCallId: `arriving-${index}`, toolName: "apply_patch", toolDescription: `Apply patch ${index}` } },
    });
  }
  const response = await page.request.get(`/api/sessions/${encodeURIComponent(PAYMENTS)}/events?tail=true&compact=true&limit=1`);
  const latest = await response.json();
  await expect.poll(async () => Number(await viewport.getAttribute("data-synced-through"))).toBeGreaterThanOrEqual(latest.highWatermark);
  if (follow) await viewport.press("End");
  else await viewport.evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100000 }));
    element.scrollTop = -300;
  });
  await expect(viewport).toHaveAttribute("data-buffered-events", "2414");
  if (!follow) {
    const distance = await viewport.evaluate((element) => -element.scrollTop);
    expect(distance).toBeGreaterThanOrEqual(300);
    return;
  }
  const last = viewport.locator('.tool-call-group[data-phase="running"] .tool-toggle');
  await expect(last).toHaveText("Apply patch 11");
  await expect.poll(() => viewport.evaluate((element) => Math.abs(element.scrollTop))).toBeLessThanOrEqual(1);
  const bottom = await last.evaluate((element) => element.getBoundingClientRect().bottom);
  expect(bottom).toBeLessThanOrEqual((await viewport.boundingBox()).y + (await viewport.boundingBox()).height + 1);
});
}

for (const width of [1440, 390]) {
  test(`the upper history boundary shows loading without moving the visible tool at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const releases = [];
    await page.route("**/events?**", async (route) => {
      if (!new URL(route.request().url()).searchParams.has("before") || releases.length) { await route.continue(); return; }
      const response = await route.fetch();
      await new Promise((resolve) => releases.push(resolve));
      await route.fulfill({ response });
    });
    try {
      await open(page, request, { denseTools: 2000, toolTail: true });
      const viewport = page.locator("#events");
      const dots = page.locator("#conversation-view .history-edge-loading");
      const layout = () => page.locator(".conversation-heading, #events, #message-form").evaluateAll(elements =>
        elements.map(el => el.getBoundingClientRect().toJSON()));
      await expect(dots).toBeHidden();
      const before = await layout();
      // Expanding the group can reach the boundary before the first wheel event.
      await page.evaluate(() => {
        const loader = document.querySelector(".history-edge-loading");
        const status = document.querySelector("#history-loading");
        window.historyDotDelay = new Promise(resolve => {
          const observer = new MutationObserver(() => {
            if (status.hidden || status.dataset.edge !== "older") return;
            observer.disconnect();
            const start = document.timeline.currentTime;
            requestAnimationFrame(function sample(time) {
              if (Number(getComputedStyle(loader).opacity) > 0) resolve(time - start);
              else requestAnimationFrame(sample);
            });
          });
          observer.observe(status, { attributes: true });
        });
      });
      await viewport.locator(".tool-toggle").click();
      await viewport.evaluate((element) => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 }));
        element.scrollTop = -element.scrollHeight;
      });
      await expect.poll(() => releases.length).toBeGreaterThan(0);
      await expect(page.locator("#history-loading")).toHaveAttribute("data-edge", "older");
      await expect(page.locator("#history-loading")).toHaveJSProperty("hidden", false);
      await expect(page.locator("#history-loading")).toHaveText("Loading earlier messages…");
      await expect(page.locator("#history-loading")).toHaveCSS("clip-path", "inset(50%)");
      await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
      const waiting = await viewport.evaluate((element) => {
        const tool = element.querySelector(".tool-call"), badge = tool.querySelector(".tool-badge");
        const top = element.getBoundingClientRect().top;
        return { id: tool.dataset.toolCallId, offset: badge.getBoundingClientRect().top - top,
          composerTop: document.querySelector("#message-form").getBoundingClientRect().top,
          oldest: Number(element.dataset.oldestSequence) };
      });
      await expect(page.locator(".conversation-heading #history-loading")).toHaveCount(0);
      await expect(dots).toHaveCSS("opacity", "1");
      expect(await page.evaluate(() => window.historyDotDelay)).toBeGreaterThanOrEqual(240);
      await expect(dots.locator("span")).toHaveCount(3);
      await expect(dots.locator("span").first()).toHaveCSS("animation-name", "navigation-dot-pulse");
      await expect(dots).toHaveCSS("pointer-events", "none");
      const area = await viewport.boundingBox(), center = await dots.locator("span").nth(1).boundingBox();
      expect(center.y - area.y).toBeCloseTo(12, 0);
      expect(center.x + center.width / 2).toBeCloseTo(area.x + area.width / 2, 0);
      expect(await layout()).toEqual(before);
      const target = page.locator(`.tool-call[data-tool-call-id="${waiting.id}"] .tool-badge`);
      expect((await target.boundingBox()).y - area.y).toBeCloseTo(waiting.offset, 0);
      await page.screenshot({ path: info.outputPath("upper-boundary-loading.png"), fullPage: true });
      if (width === 390) {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect(dots.locator("span").first()).toHaveCSS("animation-name", "none");
        await expect(dots).toBeVisible();
      }
      releases[0]();
      await expect.poll(async () => Number(await viewport.getAttribute("data-oldest-sequence"))).toBeLessThan(waiting.oldest);
      await expect(dots).toBeHidden();
      expect(await layout()).toEqual(before);
      await expect(target).toBeVisible();
      const offset = await target.evaluate((element) => element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
      expect(Math.abs(offset - waiting.offset)).toBeLessThan(1);
      await expect.poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight + element.scrollTop)).toBeGreaterThan(0);
      expect((await page.locator("#message-form").boundingBox()).y).toBe(waiting.composerTop);
      await expect(page.locator("#history-loading")).toBeHidden();
      await info.attach("upper-boundary-anchor", { body: JSON.stringify({ width, before: waiting.offset, after: offset }), contentType: "application/json" });
    } finally {
      for (const release of releases) release();
    }
  });

  test(`capsule row geometry is exact and the last badge is reachable at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, request, { denseTools: 1200, toolTail: true });
    await page.locator("#events .tool-toggle").click();
    await page.locator("#events").focus();
    await page.keyboard.press("End");
    await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
    const geometry = await page.locator("#events").evaluate((viewport) => {
      const rows = [...viewport.querySelectorAll(".virtual-item:has(> .tool-call)")];
      const errors = rows.map((row) => row.getBoundingClientRect().height
        - row.querySelector(".tool-call").getBoundingClientRect().height
        - parseFloat(getComputedStyle(row).paddingTop) - parseFloat(getComputedStyle(row).paddingBottom));
      const last = viewport.querySelector('.tool-call[data-tool-call-id="dense-1199"]');
      return {
        maximumHeightError: Math.max(...errors.map(Math.abs)),
        tailGap: -viewport.scrollTop,
        lastBottom: last?.getBoundingClientRect().bottom,
        viewportBottom: viewport.getBoundingClientRect().bottom,
      };
    });
    await info.attach("row-geometry", { body: JSON.stringify(geometry), contentType: "application/json" });
    expect(geometry.maximumHeightError).toBeLessThan(1);
    expect(Math.abs(geometry.tailGap)).toBeLessThanOrEqual(1);
    expect(geometry.lastBottom).toBeLessThanOrEqual(geometry.viewportBottom + 1);
    expect(geometry.viewportBottom - geometry.lastBottom).toBeCloseTo(width === 390 ? 16 : 28, 0);
  });

  test(`sender headings retain the requested breathing room at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 1100 });
    await open(page, request, { messageRhythm: true });
    const sections = await page.locator(".event:has(.event-header), .speaker-row:not(:has(.running-row, .reply-waiting))").evaluateAll((items) => items.map((item) => {
      const block = item.getBoundingClientRect();
      const heading = item.querySelector(".event-header").getBoundingClientRect();
      const content = item.querySelector(".event-content, .markdown")?.getBoundingClientRect() ?? heading;
      return { top: heading.top - block.top, bottom: block.bottom - content.bottom, user: item.classList.contains("user") };
    }));
    expect(sections.length).toBeGreaterThan(2);
    for (const section of sections) {
      expect(section.top).toBe(section.user ? 4 : 12);
      expect(section.bottom).toBe(section.user ? 12 : 0);
    }
  });
}
