import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, MACHINE, PAYMENTS } from "./fixtures.mjs";
import { chooseSessionFilter, openUserIndex } from "./panels.mjs";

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

for (const input of ["wheel", "touch"]) test(`${input} over filtered sessions reaches the last session and then the lower groups`, async ({ page, context, request }, info) => {
  await page.setViewportSize({ width: input === "wheel" ? 1280 : 390, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  const response = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { manySessions: 40, projectGroups: 4 },
  });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await chooseSessionFilter(page, "machine", MACHINE);
  await page.keyboard.press("Escape");
  await page.locator("#machines-tab").click();
  const nav = page.locator("#workspace-tabs");
  const list = page.locator("#session-browser .registry-scroll");
  await expect(nav.locator("[data-folding]")).toHaveCount(0);
  await nav.evaluate(el => { el.scrollTop = 0; });
  await list.evaluate(el => { el.scrollTop = 0; });
  const down = async () => {
    if (input === "touch") return swipe(context, page, list, -110);
    await list.hover();
    await page.mouse.wheel(0, 240);
  };
  await page.screenshot({ path: info.outputPath("filtered-sidebar.png"), animations: "disabled" });
  await down();
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await expect(nav).toHaveJSProperty("scrollTop", 0);
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(list.locator(".session-card").last()).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#connections-tab")).not.toBeInViewport({ ratio: 1 });
  await down();
  await expect(page.locator("#connections-tab")).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

for (const input of ["wheel", "trackpad", "touch"]) test.describe(`continuous ${input}`, () => {
  const phone = input === "touch";
  test.use({ isMobile: phone, hasTouch: phone, viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 720 } });

  test("one gesture crosses the Projects boundary in either direction", async ({ page, context, request }) => {
    const reset = await request.post(`${CONTROL_URL}/reset`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { manySessions: 60, projectGroups: 4, smoothHistory: 60 },
    });
    expect(reset.ok()).toBe(true);
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    const chat = page.locator("#events");
    await expect.poll(() => chat.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    if (phone) await page.locator("#conversation-nav-toggle").tap();
    await page.locator("#machines-tab").click();
    const nav = page.locator("#workspace-tabs");
    const list = page.locator("#session-browser .registry-scroll");
    await expect(nav.locator("[data-folding]")).toHaveCount(0);
    await expect(list).toHaveCSS("overscroll-behavior-y", "auto");
    const chatTop = await chat.evaluate(el => el.scrollTop);
    const extent = el => el.scrollHeight - el.clientHeight;
    const outer = await nav.evaluate(extent), inner = await list.evaluate(extent);
    expect(outer).toBeGreaterThan(17);
    expect(inner).toBeGreaterThan(120);
    for (const direction of [1, -1]) {
      const down = direction > 0;
      const start = [down ? inner - 120 : 120, down ? 0 : outer];
      expect(await list.evaluate(async (el, [top, offset]) => {
        const nav = el.closest("#workspace-tabs");
        el.scrollTop = top;
        nav.scrollTop = offset;
        await new Promise(requestAnimationFrame);
        return [el.scrollTop, nav.scrollTop];
      }, start)).toEqual(start);
      const box = await list.boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      if (phone) await swipe(context, page, list, -326 * direction);
      else if (input === "trackpad") {
        const cdp = await context.newCDPSession(page);
        try {
          await cdp.send("Input.synthesizeScrollGesture", {
            x, y, yDistance: -540 * direction, speed: 1100, gestureSourceType: "mouse", preventFling: true,
          });
        } finally { await cdp.detach(); }
      } else {
        await page.mouse.move(x, y);
        await page.mouse.wheel(0, 137 * direction);
      }
      await expect(list).toHaveJSProperty("scrollTop", down ? inner : 0);
      // A short wheel tick transfers only its 17px remainder, not the whole delta.
      const transfer = input === "wheel" ? 17 : outer;
      await expect(nav).toHaveJSProperty("scrollTop", down ? transfer : outer - transfer);
      await expect(chat).toHaveJSProperty("scrollTop", chatTop);
      expect(await page.evaluate(() => scrollY)).toBe(0);
    }
  });
});

for (const input of ["wheel", "touch"]) test(`${input} over the first project can reveal the clipped Projects toolbar`, async ({ page, context, request }) => {
  await page.setViewportSize({ width: input === "wheel" ? 1280 : 390, height: 776 });
  const response = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { manySessions: 60, projectGroups: 4 },
  });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator("#machines-tab").click();
  const navigation = page.locator("#workspace-tabs");
  const projects = page.locator("#session-browser .registry-scroll");
  await expect(navigation.locator("[data-folding]")).toHaveCount(0);
  await navigation.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await projects.evaluate(el => { el.scrollTop = 0; });
  await expect(page.locator("#sessions-tab")).not.toBeInViewport({ ratio: 1 });
  if (input === "touch") await swipe(context, page, projects, 120);
  else {
    const box = await projects.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -240);
  }
  await expect(navigation).toHaveJSProperty("scrollTop", 0);
  await expect(page.locator("#sessions-tab")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#session-add")).toBeInViewport({ ratio: 1 });
  await expect(projects).toHaveJSProperty("scrollTop", 0);
  await expect(navigation).toHaveCSS("overscroll-behavior-y", "none");
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test("swiping beyond nested machine and connection lists does not move the sidebar", async ({ page, context, request }) => {
  await page.setViewportSize({ width: 390, height: 510 });
  const headers = { authorization: `Bearer ${TEST_TOKEN}` };
  const control = async (action, data) => expect((await request.post(`${CONTROL_URL}/${action}`, { headers, data })).ok()).toBe(true);
  await control("reset", { manySessions: 40 });
  for (let i = 0; i < 12; i++) {
    await control("machine", { id: `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`, hostname: `build-${i}`, connected: true });
  }
  await control("teams", { accounts: Array.from({ length: 16 }, (_, i) => ({ name: `account-${i}@example.com`, type: "user", current: !i })) });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").tap();
  await expandSessionProjects(page);
  const navigation = page.locator("#workspace-tabs");
  for (const group of ["machines", "connections"]) {
    await page.locator(`#${group}-tab`).tap();
    const list = page.locator(`#${group}-group .registry-scroll`);
    await expect.poll(() => list.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100);
    await expect(page.locator(`#${group}-group`)).not.toHaveAttribute("data-folding");
    await list.scrollIntoViewIfNeeded();
    const top = await navigation.evaluate(el => el.scrollTop);
    expect(top).toBeGreaterThan(0);
    await list.evaluate(el => { el.scrollTop = 0; });
    await swipe(context, page, list, 100);
    expect(await list.evaluate(el => el.scrollTop)).toBe(0);
    await swipe(context, page, list, -100);
    await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await swipe(context, page, list, -100);
    expect(await list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeCloseTo(0, 0);
    expect(await navigation.evaluate(el => el.scrollTop)).toBe(top);
    expect(await page.evaluate(() => scrollY)).toBe(0);
  }
});

test("navigation, search, menus and project lists suppress bounce without trapping normal scrolling", async ({ page, request, context, browserName }) => {
  const headers = { authorization: `Bearer ${TEST_TOKEN}` };
  expect((await request.post(`${CONTROL_URL}/reset`, { headers, data: { manySessions: 100 } })).ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").tap();
  const navigation = page.locator("#workspace-tabs");
  await expect(navigation).toBeVisible();
  await expect(navigation).toHaveCSS("overscroll-behavior-y", "none");
  await expect(page.locator("#session-browser .registry-scroll")).toHaveCSS("overscroll-behavior-y", "none");
  await page.locator("#machines-tab").tap();
  await expect(page.locator("#machine-tree-scroll")).toHaveCSS("overscroll-behavior-y", "none");
  await page.locator("#connections-tab").tap();
  await expect(page.locator("#connections-group .registry-scroll")).toHaveCSS("overscroll-behavior-y", "none");
  await page.getByRole("button", { name: "Global search", exact: true }).tap();
  const results = page.locator("#global-search-results");
  await expect(results).toHaveCSS("overscroll-behavior-y", "none");
  await page.locator("#global-search-input").press("ArrowUp");
  await expect.poll(() => results.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await page.locator('#session-list [data-project="/workspace/services/payments-api"] .project-open').tap();
  const project = page.locator(".project-scroll");
  await expect(project).toHaveCSS("overscroll-behavior-y", "none");
  await page.locator("#project-status").tap();
  await expect(page.getByRole("listbox", { name: "Project status" })).toHaveCSS("overscroll-behavior-y", "none");
  await page.keyboard.press("Escape");
  await page.locator(".project-intro .project-emblem").tap();
  await expect(page.getByRole("dialog", { name: "Project appearance" })).toHaveCSS("overscroll-behavior-y", "none");
  await page.keyboard.press("Escape");
  const bottom = await project.evaluate(el => el.scrollHeight - el.clientHeight);
  expect(bottom).toBeGreaterThan(0);
  for (const edge of [0, bottom]) {
    await project.evaluate((el, edge) => { el.scrollTop = edge; }, edge);
    const distance = edge === 0 ? 100 : -100;
    if (browserName === "chromium") await swipe(context, page, project, distance);
    else await project.evaluate((el, dy) => el.scrollBy(0, -dy), distance);
    expect(await project.evaluate(el => el.scrollTop)).toBeCloseTo(edge, 0);
  }
  if (browserName === "chromium") await swipe(context, page, project, 100);
  else await project.evaluate(el => el.scrollBy(0, -100));
  await expect.poll(() => project.evaluate(el => el.scrollTop)).toBeLessThan(bottom);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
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

test("a message changing height in the same frame as a swipe does not undo the swipe", async ({ page }) => {
  await setup(page, "end", "end");
  const movement = await page.evaluate(async () => {
    const { viewport, list, touch, release } = window.scrollFixture;
    list.scrollToSequence(50);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const marker = list.cache.get("row-49").element;
    const before = marker.getBoundingClientRect().top;
    touch();
    viewport.scrollTop -= 64;
    list.cache.get("row-52").element.style.height = "160px";
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    release();
    return marker.getBoundingClientRect().top - before;
  });
  expect(movement).toBeCloseTo(64, 0);
});

test("a late message resize keeps the reading line in place before the next paint", async ({ page }) => {
  await setup(page, "end", "end");
  const result = await page.evaluate(async () => {
    const { list } = window.scrollFixture;
    list.scrollToSequence(50);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const marker = list.cache.get("row-49").element, later = list.cache.get("row-52").element;
    const before = marker.getBoundingClientRect().top;
    let repacks = 0;
    const rebuild = list.rebuild.bind(list);
    list.rebuild = () => { repacks++; return rebuild(); };
    const first = await new Promise(resolve => {
      const observer = new ResizeObserver(() => {
        observer.disconnect(); resolve(marker.getBoundingClientRect().top - before);
      });
      observer.observe(later);
      later.style.height = "160px";
    });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { first, settled: marker.getBoundingClientRect().top - before, repacks };
  });
  expect(result).toEqual({ first: 0, settled: 0, repacks: 0 });
});

for (const distance of [0, 64]) test(`resizing the message viewport preserves ${distance}px of reader movement before paint`, async ({ page }) => {
  await setup(page, "end", "end");
  const result = await page.evaluate(async distance => {
    const { viewport, list, touch, release } = window.scrollFixture;
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    list.scrollToSequence(50);
    await settle();
    const marker = list.cache.get("row-49").element;
    const before = marker.getBoundingClientRect().top;
    if (distance) touch();
    const first = await new Promise(resolve => {
      const observer = new ResizeObserver(() => {
        observer.disconnect(); resolve(marker.getBoundingClientRect().top - before);
      });
      observer.observe(viewport);
      viewport.style.height = "320px";
      viewport.scrollTop -= distance;
    });
    await settle();
    if (distance) release();
    return { first, settled: marker.getBoundingClientRect().top - before };
  }, distance);
  expect(result).toEqual({ first: distance, settled: distance });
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

test("loading earlier calls into the first collapsed tool group preserves the visible reply", async ({ page }) => {
  await setup(page, "end", "end");
  const result = await page.evaluate(async () => {
    const { groupToolActivities } = await import("/test-harness.js");
    const { list, items } = window.scrollFixture;
    const history = items.map((item, index) => index >= 15 && index < 23
      ? { ...item, tool: { status: "Completed", toolName: "view" }, event: { sessionId: "test", generation: "g", data: {} } }
      : item);
    list.setItems(groupToolActivities(history.slice(20)));
    list.scrollToStart();
    const reply = list.cache.get("row-23").element;
    const before = reply.getBoundingClientRect().top;
    list.setItems(groupToolActivities(history));
    return { connected: reply.isConnected, shift: reply.getBoundingClientRect().top - before };
  });
  expect(result).toEqual({ connected: true, shift: 0 });
});

test("prepending history anchors the visible reply rather than a tool row that changed height", async ({ page }) => {
  await setup(page, "end", "end");
  const shift = await page.evaluate(() => {
    const { list, items } = window.scrollFixture;
    const tool = { ...items[20], revision: "compact" };
    list.anchorElement = (item, el) => item.key === items[21].key ? el : null;
    list.renderItem = (item, existing) => {
      const el = existing ?? document.createElement("div");
      el.textContent = item.key;
      el.style.height = item.revision === "complete" ? "200px" : "40px";
      return el;
    };
    list.setItems([tool, ...items.slice(21)]);
    list.scrollToStart();
    const reply = list.cache.get(items[21].key).element;
    const before = reply.getBoundingClientRect().top;
    list.setItems([...items.slice(0, 20), { ...tool, revision: "complete" }, ...items.slice(21)]);
    return reply.getBoundingClientRect().top - before;
  });
  expect(Math.abs(shift)).toBeLessThan(1);
});

test("earlier history opens during touch while a hydrated reply waits for settlement", async ({ page }) => {
  await setup(page, "end", "end");
  const result = await page.evaluate(() => {
    const { list, items, touch, release } = window.scrollFixture;
    list.scrollToSequence(50);
    touch();
    const tail = { ...items.at(-1), revision: "hydrated" };
    list.setItems([{ key: "older", revision: "1", sequence: 0 }, ...items.slice(0, -1), tail]);
    const held = list.items.at(-1).revision, first = list.items[0].key;
    release();
    return { held, settled: list.items.at(-1).revision, first };
  });
  expect(result).toEqual({ held: "1", settled: "hydrated", first: "older" });
});

test("a live append cannot stall earlier pages while a finger stays down", async ({ page }) => {
  await setup(page, "end", "end");
  const result = await page.evaluate(() => {
    const { list, items, touch, release } = window.scrollFixture;
    list.scrollToSequence(50);
    const anchor = list.cache.get("row-50").wrapper;
    const top = anchor.getBoundingClientRect().top;
    touch();
    let next = [...items, { key: "newer", sequence: 101, revision: "1" }];
    list.setItems(next);
    const held = [];
    for (const sequence of [0, -1]) {
      next = [{ key: `older:${sequence}`, sequence, revision: "1" }, ...next];
      list.setItems(next);
      held.push([list.items[0].key, list.items.at(-1).key, anchor.getBoundingClientRect().top - top]);
    }
    release();
    return { held, tail: list.items.at(-1).key, drift: anchor.getBoundingClientRect().top - top };
  });
  expect(result.held).toEqual([["older:0", "row-99", 0], ["older:-1", "row-99", 0]]);
  expect(result.tail).toBe("newer");
  expect(result.drift).toBe(0);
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
