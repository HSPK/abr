import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";

async function fixture(page, origin = "start") {
  await page.goto("/");
  await page.evaluate(async origin => {
    const { VirtualList } = await import("/test-harness.js");
    const viewport = document.createElement("div");
    viewport.style.cssText = "position:fixed;inset:30px auto auto 30px;width:500px;height:400px;overflow:auto;background:white;z-index:1000";
    if (origin === "end") viewport.style.contain = "layout";
    document.body.append(viewport);
    const mounted = [], scrolls = [], intents = [], prepared = [];
    const list = new VirtualList({ viewport, origin, estimate: () => 40, overscan: 4,
      rowGap: origin === "end" ? () => 0 : undefined,
      prepare: item => { prepared.push(item.key); return true; },
      render: item => {
        const row = document.createElement("div");
        row.style.height = "40px";
        row.textContent = item.key;
        return row;
      },
      onMount: item => mounted.push({ key: item.key, count: list.rows.childElementCount,
        top: list.cache.get(item.key).wrapper.getBoundingClientRect().top }),
      onScroll: state => scrolls.push(state),
      onScrollIntent: () => intents.push({ top: list.scrollTop, direction: list.scrollDirection }),
    });
    const items = Array.from({ length: 1000 }, (_, index) => ({ key: `row-${index}`, sequence: index + 1, revision: "1" }));
    window.scrollWork = { list, viewport, items, mounted, scrolls, intents, prepared };
  }, origin);
}

test("bottom-origin messages commit each range and its spacers in a single layout", async ({ page }) => {
  await fixture(page, "end");
  await page.evaluate(() => window.scrollWork.list.setItems(window.scrollWork.items, { follow: true }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const layouts = async () => (await cdp.send("Performance.getMetrics")).metrics.find(m => m.name === "LayoutCount").value;
  const before = await layouts();
  const result = await page.evaluate(async () => {
    const { list, viewport, prepared } = window.scrollWork;
    for (let i = 100; i <= 500; i += 50) list.scrollToSequence(i);
    const initial = [...list.mounted];
    const left = list.positions.get(initial[0]), right = list.positions.get(initial.at(-1));
    const eager = prepared.length;
    for (const deltaY of [-1, -1, 1]) {
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY }));
      viewport.scrollTop += deltaY;
      await new Promise(requestAnimationFrame);
    }
    return { eager, prepared, expected: [list.items[left - 1].key, list.items[right + 1].key],
      initial, final: [...list.mounted] };
  });
  expect(await layouts() - before).toBeLessThanOrEqual(11);
  expect(result.eager).toBe(0);
  expect(result.prepared).toEqual(result.expected);
  expect(result.final).toEqual(result.initial);
});

test("mount notifications read a fully committed virtual range without per-row layout flushes", async ({ page }, info) => {
  await fixture(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const before = await cdp.send("Performance.getMetrics");
  const result = await page.evaluate(() => {
    const f = window.scrollWork;
    const observer = new MutationObserver(() => {});
    observer.observe(f.list.rows, { childList: true });
    f.list.setItems(f.items, { follow: false });
    const inserts = observer.takeRecords().filter(record => record.addedNodes.length).length;
    observer.disconnect();
    return { notifications: f.mounted, mounted: f.list.mounted.size, inserts };
  });
  const after = await cdp.send("Performance.getMetrics");
  const layouts = after.metrics.find(item => item.name === "LayoutCount").value - before.metrics.find(item => item.name === "LayoutCount").value;
  await info.attach("mount-work", { body: JSON.stringify({ ...result, layouts }), contentType: "application/json" });
  await writeFile(info.outputPath("mount-work.json"), JSON.stringify({ ...result, layouts }, null, 2));
  expect(result.notifications.length).toBeGreaterThan(10);
  expect(result.inserts).toBe(1);
  expect(result.notifications.every(item => item.count === result.mounted)).toBe(true);
  expect(layouts).toBeLessThan(6);
});

test("a burst of wheel and native scroll events publishes one scroll update per frame", async ({ page }) => {
  await fixture(page);
  const result = await page.evaluate(async () => {
    const f = window.scrollWork;
    f.list.setItems(f.items);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    f.list.scrollToSequence(500);
    await new Promise(requestAnimationFrame);
    f.scrolls.length = 0;
    for (let i = 0; i < 20; i++) {
      f.viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 }));
      f.viewport.scrollTop -= 10;
      f.viewport.dispatchEvent(new Event("scroll"));
    }
    const immediate = { intents: f.intents.length, updates: f.scrolls.length, direction: f.intents.at(-1)?.direction };
    await new Promise(requestAnimationFrame);
    const result = { updates: f.scrolls.length, direction: f.scrolls.at(-1)?.direction,
      following: f.list.following, mounted: f.list.mounted.size, immediate };
    f.list.dispose();
    return result;
  });
  expect(result.updates).toBe(1);
  expect(result.immediate).toEqual({ intents: 20, updates: 0, direction: "older" });
  expect(result.direction).toBe("older");
  expect(result.following).toBe(false);
  expect(result.mounted).toBeLessThan(30);
});

test("a synchronous range update consumes an already scheduled layout", async ({ page }) => {
  await fixture(page);
  const rebuilds = await page.evaluate(async () => {
    const f = window.scrollWork;
    f.list.setItems(f.items, { follow: false });
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    let count = 0;
    const rebuild = f.list.rebuild.bind(f.list);
    f.list.rebuild = () => { count++; return rebuild(); };
    f.list.requestLayout();
    f.list.setItems(f.items, { follow: false });
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    f.list.dispose();
    return count;
  });
  expect(rebuilds).toBe(1);
});

test("reading consecutive rows reuses overscan without gaps on direction changes or jumps", async ({ page }, info) => {
  await fixture(page);
  const result = await page.evaluate(async () => {
    const { list, viewport, items } = window.scrollWork;
    const frame = () => new Promise(requestAnimationFrame);
    list.setItems(items);
    list.scrollToSequence(500);
    await frame();
    await frame();
    let changes = 0, uncovered = 0, maxMounted = 0;
    const observer = new MutationObserver(() => changes++);
    observer.observe(list.rows, { childList: true });
    const offsets = [...Array.from({ length: 30 }, () => -40), ...Array.from({ length: 30 }, () => 40), -12000];
    for (const delta of offsets) {
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: delta }));
      viewport.scrollTop += delta;
      await frame();
      const bounds = viewport.getBoundingClientRect();
      if (list.rows.firstElementChild.getBoundingClientRect().top > bounds.top + 1 ||
          list.rows.lastElementChild.getBoundingClientRect().bottom < bounds.bottom - 1) uncovered++;
      maxMounted = Math.max(maxMounted, list.mounted.size);
    }
    observer.disconnect();
    list.dispose();
    return { steps: offsets.length, changes, uncovered, maxMounted };
  });
  await info.attach("overscan-work", { body: JSON.stringify(result), contentType: "application/json" });
  expect(result.uncovered).toBe(0);
  expect(result.maxMounted).toBeLessThan(21);
  expect(result.changes).toBeLessThan(result.steps / 3);
});
