import { test, expect } from "@playwright/test";

async function harness(page) {
  await page.route("**/flow-harness", (route) => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><html><head><link rel="stylesheet" href="/assets/index.css"></head><body><div id="flow-viewport" class="events"></div></body></html>',
  }));
  await page.goto("/flow-harness");
  await page.evaluate(async () => {
    const { VirtualList } = await import("/test-harness.js");
    const { createRenderer } = await import("/test-harness.js");
    const render = createRenderer(() => "", () => {});
    const viewport = document.querySelector("#flow-viewport");
    viewport.style.cssText = "flex:none;width:520px;height:240px;overflow:auto;padding:16px";
    const items = Array.from({ length: 2000 }, (_, index) => ({
      key: `tool:${index}`, revision: `revision:${index}`, sequence: index + 1,
      event: { id: `event-${index}`, type: "tool.execution_start", data: {} },
      tool: { toolCallId: `call-${index}`, toolName: "view", status: "Completed", durationMs: 10, arguments: "Already cached arguments", output: "Already cached output" },
    }));
    const list = new VirtualList({
      viewport, render: (item, existing) => render.event(item, existing), estimate: () => 34,
      dispose: render.disposeEvent,
      inlineWidth: (item, element, open) => !open && !element?.open ? render.toolWidth(item.tool.toolName) : null,
      maximum: 400, cacheLimit: 64, overscan: 1,
    });
    window.flowFixture = { list, items, render };
    list.setItems(items, { follow: false });
    await document.fonts.ready;
    render.clearToolMeasurements();
    list.refreshLayout();
  });
}

test("task dialog survives source capsule eviction without changing timeline geometry", async ({ page }) => {
  await harness(page);
  const tool = page.locator('.tool-call[data-tool-call-id="call-0"]');
  const height = await page.locator("#flow-viewport").evaluate((element) => element.scrollHeight);
  await tool.locator(".tool-badge").click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("Already cached output");
  expect(await page.locator("#flow-viewport").evaluate((element) => element.scrollHeight)).toBe(height);
  await page.locator("#flow-viewport").evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(tool).toHaveCount(0);
  expect(await page.evaluate(() => window.flowFixture.list.cache.has("tool:0"))).toBe(false);
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await page.evaluate(() => window.flowFixture.list.scrollToSequence(1));
  await expect(tool.locator(".tool-badge")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("Already cached output");
  await page.locator("#tool-dialog-close").click();
  await expect(page.locator(".tool-body")).toHaveCount(0);
  await expect(tool.locator(".tool-badge")).toBeFocused();
});

test("virtual cache eviction and clear dispose every Solid row exactly once", async ({ page }) => {
  await harness(page);
  const counts = await page.evaluate(() => {
    const { list, items, render } = window.flowFixture;
    list.clear();
    const created = new Set(), disposed = new Set();
    let duplicate = false;
    list.renderItem = (item, existing) => {
      const element = render.event(item, existing);
      if (!existing) created.add(element);
      return element;
    };
    list.disposeItem = element => {
      duplicate ||= disposed.has(element);
      disposed.add(element);
      render.disposeEvent(element);
    };
    list.setItems(items, { follow: false });
    list.scrollToSequence(1900);
    const evicted = disposed.size;
    list.clear();
    return { created: created.size, disposed: disposed.size, evicted, duplicate };
  });
  expect(counts.evicted).toBeGreaterThan(0);
  expect(counts.created).toBe(counts.disposed);
  expect(counts.duplicate).toBe(false);
});

test("wrapped capsule anchors survive prepending and width changes without reordering", async ({ page }) => {
  await harness(page);
  await page.evaluate(() => {
    const { list, items } = window.flowFixture;
    list.setItems(items.slice(200, 1200), { follow: false });
    list.scrollToSequence(600);
  });
  const anchor = await page.evaluate(() => window.flowFixture.list.anchor().key);
  const target = page.locator(`[data-entry-key="${anchor}"]`);
  const before = await target.evaluate((element) => element.getBoundingClientRect().top);
  await page.evaluate(() => {
    const { list, items } = window.flowFixture;
    list.setItems(items.slice(180, 1200), { follow: false });
  });
  expect(Math.abs(await target.evaluate((element) => element.getBoundingClientRect().top) - before)).toBeLessThan(1);
  const next = await page.evaluate(() => window.flowFixture.list.anchor().key);
  const resizing = page.locator(`[data-entry-key="${next}"]`);
  const top = await resizing.evaluate((element) => element.getBoundingClientRect().top);
  await page.evaluate(() => {
    document.querySelector("#flow-viewport").style.width = "360px";
    window.flowFixture.list.refreshLayout();
  });
  expect(Math.abs(await resizing.evaluate((element) => element.getBoundingClientRect().top) - top)).toBeLessThan(1);
  const ids = await page.locator("#flow-viewport [data-sequence]").evaluateAll((items) => items.map((item) => Number(item.dataset.sequence)));
  expect(ids).toEqual([...ids].sort((a, b) => a - b));
  expect(new Set(ids).size).toBe(ids.length);
});

test("fractional viewport widths keep physical tool rows aligned with their packed insets", async ({ page }) => {
  await harness(page);
  const geometry = await page.evaluate(() => {
    const { list, items, render } = window.flowFixture;
    const start = 46, end = 46, width = render.toolWidth("view");
    list.inlineInsets = () => ({ start, end });
    list.viewport.style.padding = "0";
    list.viewport.style.width = `${start + end + width * 10 + 6 * 9 - .25}px`;
    list.setItems(items.slice(0, 40));
    const rows = new Map();
    const mismatches = [];
    for (const [index, item] of list.items.entries()) {
      const wrapper = list.cache.get(item.key)?.wrapper;
      if (!wrapper?.isConnected) continue;
      const rect = wrapper.getBoundingClientRect(), row = list.itemRows[index];
      if (rows.has(row) && Math.abs(rows.get(row) - rect.top) > .1) mismatches.push(item.key);
      rows.set(row, rect.top);
    }
    return { mismatches, tops: [...rows.values()], starts: list.layoutRows.map(row =>
      list.cache.get(list.items[row.start].key).wrapper.getBoundingClientRect().left -
      list.rows.getBoundingClientRect().left) };
  });
  expect(geometry.mismatches).toEqual([]);
  expect(new Set(geometry.tops).size).toBe(geometry.tops.length);
  expect(geometry.starts.every(start => Math.abs(start - 46) < .1)).toBe(true);
});

test("subpixel resizing repacks capsules even when rounded clientWidth does not change", async ({ page }) => {
  await harness(page);
  const before = await page.evaluate(() => {
    const { list, items, render } = window.flowFixture;
    list.inlineInsets = () => ({ start: 46, end: 46 });
    list.viewport.style.padding = "0";
    list.viewport.style.width = `${92 + render.toolWidth("view") * 10 + 6 * 9 + .25}px`;
    list.setItems(items.slice(0, 40));
    return { client: list.viewport.clientWidth, available: list.availableWidth };
  });
  await page.evaluate(() => {
    const { list } = window.flowFixture;
    list.viewport.style.width = `${parseFloat(list.viewport.style.width) - .5}px`;
  });
  expect(await page.locator("#flow-viewport").evaluate(element => element.clientWidth)).toBe(before.client);
  await expect.poll(() => page.evaluate(() => window.flowFixture.list.availableWidth)).toBe(before.available - 1);
  expect(await page.evaluate(() => {
    const { list } = window.flowFixture;
    return list.layoutRows.every(row => {
      const start = list.cache.get(list.items[row.start].key).wrapper.getBoundingClientRect();
      const end = list.cache.get(list.items[row.end - 1].key).wrapper.getBoundingClientRect();
      return Math.abs(start.top - end.top) < .1;
    });
  })).toBe(true);
});

test("a small upward scroll leaves live following even inside the bottom threshold", async ({ page }) => {
  await harness(page);
  await page.evaluate(() => {
    const { list, items } = window.flowFixture;
    list.setItems(items, { follow: true });
    list.viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
    list.viewport.scrollTop -= 20;
  });
  await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
  const before = await page.locator("#flow-viewport").evaluate((element) => element.scrollTop);
  expect(await page.evaluate(() => window.flowFixture.list.following)).toBe(false);
  await page.evaluate(() => window.flowFixture.list.refreshLayout());
  expect(Math.abs(await page.locator("#flow-viewport").evaluate((element) => element.scrollTop) - before)).toBeLessThan(1);
});

test("stationary scroll events cannot reverse the user's reading direction", async ({ page }) => {
  await harness(page);
  await page.evaluate(async () => {
    const { list } = window.flowFixture;
    list.suppressedUntil = 0;
    list.scrollDirection = "older";
    list.lastScrollTop = list.viewport.scrollTop;
    list.viewport.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
  });
  expect(await page.evaluate(() => window.flowFixture.list.scrollDirection)).toBe("older");
});

test("anchor-suppressed scrolling still notifies layout without inventing user intent", async ({ page }) => {
  await harness(page);
  const counts = await page.evaluate(async () => {
    const { list } = window.flowFixture;
    const counts = { layout: 0, scroll: 0 };
    list.onLayout = () => counts.layout++;
    list.onScroll = () => counts.scroll++;
    list.suppressedUntil = performance.now() + 10000;
    list.viewport.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
    return counts;
  });
  expect(counts).toEqual({ layout: 1, scroll: 0 });
});

test("prepending row gaps preserves the content anchor rather than its former spacing", async ({ page }) => {
  await harness(page);
  await page.evaluate(() => {
    const { list, items } = window.flowFixture;
    list.rowGap = (_item, previous) => previous ? 6 : 0;
    list.estimate = () => 28;
    list.rows.classList.add("virtual-spaced");
    list.setItems(items.slice(200, 1200));
    list.scrollToStart();
  });
  const target = page.locator('.tool-call[data-tool-call-id="call-200"]');
  const before = await target.evaluate((element) => element.getBoundingClientRect().top);
  await page.evaluate(() => {
    const { list, items } = window.flowFixture;
    list.setItems(items.slice(180, 1200));
  });
  expect(Math.abs(await target.evaluate((element) => element.getBoundingClientRect().top) - before)).toBeLessThan(1);
});

for (const kind of ["tools", "messages"]) {
  test(`prepending ${kind} preserves visible content when its first sender heading disappears`, async ({ page }) => {
    await harness(page);
    await page.evaluate(async (kind) => {
      const { projectTimeline, presentTimeline, conversationGap, conversationAfter } = await import("/test-harness.js");
      const { list, render } = window.flowFixture;
      const entries = Array.from({ length: 600 }, (_, index) => ({
        sequence: index + 1,
        event: { id: `boundary-${index}`, sessionId: "boundary", generation: "g", timestamp: new Date(index * 1000).toISOString(),
          type: kind === "tools" ? "tool.execution_start" : "assistant.message",
          data: kind === "tools" ? { toolCallId: `boundary-call-${index}`, toolName: "view" } : { content: `Recorded reply ${index}.`, phase: "commentary" } },
      }));
      const present = (start) => presentTimeline(projectTimeline(entries.slice(start)));
      list.canAnchor = (item) => !item.speakerHeader;
      list.anchorElement = render.anchorElement;
      list.inlineWidth = (item) => item.tool ? render.toolWidth(item.tool.toolName) : null;
      list.estimate = (item) => item.speakerHeader ? 32 : item.tool ? 28 : 90;
      list.rowGap = conversationGap;
      list.rowAfter = conversationAfter;
      list.rows.classList.add("virtual-spaced");
      list.viewport.style.padding = "0";
      list.setItems(present(200));
      list.scrollToStart();
      window.flowFixture.prepend = () => list.setItems(present(100));
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }, kind);
    const selector = kind === "tools" ? '.tool-call[data-tool-call-id="boundary-call-200"] .tool-badge'
      : '.event[data-sequence="201"] .markdown';
    const target = page.locator(selector);
    const before = await target.evaluate((element) => element.getBoundingClientRect().top);
    await page.evaluate(() => window.flowFixture.prepend());
    await expect(target).toHaveCount(1);
    expect(Math.abs(await target.evaluate((element) => element.getBoundingClientRect().top) - before)).toBeLessThan(1);
    expect(await page.locator("#flow-viewport").evaluate((element) => element.scrollTop)).toBeGreaterThan(100);
  });
}
