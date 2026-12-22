import { chromium, test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, expandSessionProjects } from "./fixtures.mjs";

async function setup(page, request, turns = 1500) {
  const result = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { smoothHistory: turns },
  });
  expect(result.ok()).toBe(true);
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", String(turns));
}
async function openAt(page, ordinal, total) {
  const rail = page.locator("#user-overview"), bounds = await rail.boundingBox();
  const y = await rail.evaluate((rail, { ordinal, total }) => {
    const rect = rail.getBoundingClientRect();
    const markers = [...rail.querySelectorAll(".overview-marker[data-start]")];
    const center = marker => {
      const box = marker.getBoundingClientRect();
      return box.top + box.height / 2 - rect.top;
    };
    if (markers.length > 1) {
      if (ordinal <= Number(markers[0].dataset.start)) return center(markers[0]);
      for (let index = 1; index < markers.length; index++) {
        const previous = markers[index - 1], next = markers[index];
        const start = Number(previous.dataset.start), end = Number(next.dataset.start);
        if (ordinal <= end) return center(previous) + (ordinal - start) * (center(next) - center(previous)) / (end - start);
      }
      return center(markers.at(-1));
    }
    return total <= 1 ? rect.height / 2 : (ordinal - 1) * rect.height / (total - 1);
  }, { ordinal, total });
  await rail.evaluate(node => node.addEventListener("pointerup", () => {
    window.__indexTarget = Number(node.getAttribute("aria-valuenow"));
  }, { once: true }));
  await rail.click({ position: { x: bounds.width / 2, y: Math.min(bounds.height - .1, Math.max(.1, y)) } });
  await expect(page.locator("#user-index-panel")).toBeVisible();
  return page.evaluate(() => window.__indexTarget);
}
async function firstVisible(page) {
  return page.locator("#user-message-markers").evaluate(list => {
    const top = list.getBoundingClientRect().top;
    const row = [...list.querySelectorAll(".message-marker")].find(row => row.getBoundingClientRect().bottom > top + 1);
    return row && { ordinal: Number(row.dataset.userOrdinal), top: row.getBoundingClientRect().top - top };
  });
}
async function edge(page, direction) {
  const list = page.locator("#user-message-markers");
  await list.hover();
  await list.evaluate((list, direction) => { list.scrollTop = direction === "older" ? 0 : list.scrollHeight - list.clientHeight; }, direction);
  await page.mouse.wheel(0, direction === "older" ? -1 : 1);
}
for (const width of [1440, 390]) test(`message index loads upward and downward without paging buttons at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  const target = await openAt(page, 150, 1500);
  const list = page.locator("#user-message-markers");
  await expect.poll(async () => (await firstVisible(page))?.ordinal).toBe(target);
  expect(Math.abs((await firstVisible(page)).top)).toBeLessThan(2);
  await expect(page.getByRole("button", { name: /^(Previous|Next) message page$/ })).toHaveCount(0);
  const first = page.locator(`.message-marker[data-user-ordinal="${target}"]`);
  const initial = await firstVisible(page);
  await page.locator("#user-index-search").press("Tab");
  await expect(first).toBeFocused();
  expect(await firstVisible(page)).toEqual(initial);
  await first.hover(); await expect(first).toHaveCSS("border-radius", "5px");
  const before = Number(await list.getAttribute("data-total-items"));
  await edge(page, "older");
  await expect.poll(async () => Number(await list.getAttribute("data-total-items"))).toBeGreaterThan(before);
  await expect.poll(async () => (await firstVisible(page))?.ordinal).toBe(145);
  expect(Math.abs((await firstVisible(page)).top)).toBeLessThan(3);
  const older = Number(await list.getAttribute("data-total-items"));
  await edge(page, "newer");
  await expect.poll(async () => Number(await list.getAttribute("data-total-items"))).toBeGreaterThan(older);
  await page.screenshot({ path: info.outputPath("infinite-message-index.png"), animations: "disabled" });
  for (let index = 0; index < 7; index++) {
    const previous = await page.locator(".navigation-summary").textContent();
    await edge(page, "newer");
    await expect(page.locator(".navigation-summary")).not.toHaveText(previous);
  }
  expect(Number(await list.getAttribute("data-total-items"))).toBeLessThanOrEqual(288);
  expect(await page.locator(".message-marker").count()).toBeLessThanOrEqual(60);
  const previous = await page.locator(".navigation-summary").textContent();
  await edge(page, "older"); await expect(page.locator(".navigation-summary")).not.toHaveText(previous);
  expect(Number(await list.getAttribute("data-total-items"))).toBeLessThanOrEqual(288);
  const visible = await firstVisible(page);
  await page.locator(`.message-marker[data-user-ordinal="${visible.ordinal}"]`).click();
  await expect(page.locator("#user-index-panel")).toBeHidden();
  await expect(page.locator(".event.user.user-anchor-active")).toContainText(`User request ${String(visible.ordinal - 1).padStart(4, "0")}`);
});

test("bar clicks place first, boundary and last messages at the top even in a short list", async ({ page, request }) => {
  await setup(page, request, 10);
  for (const ordinal of [1, 5, 10]) {
    await openAt(page, ordinal, 10);
    await expect.poll(async () => (await firstVisible(page))?.ordinal).toBe(ordinal);
    await page.locator("#user-index-search").press("Tab");
    await expect(page.locator(`.message-marker[data-user-ordinal="${ordinal}"]`)).toBeFocused();
    expect((await firstVisible(page)).ordinal).toBe(ordinal);
    expect(Math.abs((await firstVisible(page)).top)).toBeLessThan(2);
    await page.locator("#user-index-close").click();
  }
});

test("scrolling Recent messages loads older questions before the full index is ready", async ({ page, request }) => {
  const gate = Promise.withResolvers();
  await page.route("**/user-overview?**", async route => { await gate.promise; await route.continue(); });
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch(), data = await response.json();
    data.users.messages = data.users.messages.slice(-3);
    data.users.oldestCursor = data.users.messages[0].sequence;
    data.users.hasEarlier = true;
    await route.fulfill({ response, json: data });
  });
  const list = page.locator("#user-message-markers");
  try {
    const reset = await request.post(`${CONTROL_URL}/reset`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { smoothHistory: 150 },
    });
    expect(reset.ok()).toBe(true);
    await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toContainText("Response 0149");
    await page.locator("#user-overview").press("ArrowRight");
    await expect(list).toHaveAttribute("data-total-items", "3");
    await edge(page, "older");
    await expect(list).toHaveAttribute("data-total-items", "51");
    const anchor = list.getByRole("button", { name: /^Jump to user message: User request 0147/ });
    await expect(anchor).toBeInViewport();
    gate.resolve();
    await expect(page.locator(".navigation-summary")).toHaveText("100–150 / 150");
    await expect(anchor).toBeInViewport();
    await edge(page, "older");
    await expect(page.locator(".navigation-summary")).toHaveText("52–150 / 150");
  } finally { gate.resolve(); }
});

test.describe("high-density message index", () => {
  for (const width of [1440, 390]) test(`opening the index near its end stays still at ${width}px`, async ({ request, baseURL }) => {
    const browser = await chromium.launch({ args: ["--force-device-scale-factor=2"] });
    try {
      const page = await browser.newPage({ baseURL, viewport: { width, height: 900 }, deviceScaleFactor: 2 });
      const total = 100;
      await setup(page, request, total);
      for (const ordinal of [total - 1, total]) {
        await openAt(page, ordinal, total);
        await expect.poll(async () => (await firstVisible(page))?.ordinal).toBe(ordinal);
        const samples = await page.evaluate(async ordinal => {
          const list = document.getElementById("user-message-markers"), panel = document.getElementById("user-index-panel");
          const samples = [];
          for (let frame = 0; frame < 90; frame++) {
            await new Promise(requestAnimationFrame);
            const row = list.querySelector(`.message-marker[data-user-ordinal="${ordinal}"]`);
            samples.push({ panelTop: panel.getBoundingClientRect().top, rowTop: row?.getBoundingClientRect().top,
              top: list.scrollTop, height: list.clientHeight, scrollHeight: list.scrollHeight });
          }
          return samples;
        }, ordinal);
        expect(samples.every(sample => sample.rowTop !== undefined)).toBe(true);
        for (const key of ["panelTop", "rowTop", "top", "scrollHeight"]) {
          const values = samples.map(sample => sample[key]);
          expect(Math.max(...values) - Math.min(...values), `${key}: ${JSON.stringify(samples.filter((_, index) => index % 15 === 0))}`).toBeLessThan(2);
        }
        expect(Math.abs((await firstVisible(page)).top)).toBeLessThan(2);
        await page.locator("#user-index-close").click();
      }
    } finally { await browser.close(); }
  });
});

test("opening a distant message range never offers unrelated tail rows while loading", async ({ page, request }) => {
  await setup(page, request);
  const gate = Promise.withResolvers();
  await page.route("**/user-window?offset=0&**", async route => {
    await gate.promise;
    await route.continue();
  });
  try {
    await openAt(page, 1, 1500);
    await expect(page.locator("#user-index-empty")).toHaveText("Loading messages…");
    await expect(page.locator("#user-index-empty")).toBeVisible();
    await expect(page.locator(".message-marker")).toHaveCount(0);
  } finally { gate.resolve(); }
  await expect(page.locator(".message-marker").first()).toHaveAttribute("data-user-ordinal", "1");
});

test("a pending index search keeps matching rows mounted but not actionable", async ({ page, request }) => {
  await setup(page, request);
  await openAt(page, 1, 1500);
  const search = page.locator("#user-index-search");
  const first = page.locator(".message-marker").first();
  await expect(first).toHaveAttribute("data-user-ordinal", "1");
  const row = await first.elementHandle();
  const gate = Promise.withResolvers();
  await page.route("**/user-window?**", async route => {
    if (new URL(route.request().url()).searchParams.has("q")) await gate.promise;
    await route.continue();
  });
  try {
    await search.fill("User request 00");
    await expect(first).toBeHidden();
    expect(await row.evaluate(el => el.isConnected && !!el.closest("[inert]"))).toBe(true);
    await search.press("Tab");
    await expect(page.locator("#user-index-close")).toBeFocused();
  } finally { gate.resolve(); }
  await expect(page.locator(".navigation-summary")).toHaveText("100 results");
  await expect(first).toBeVisible();
  expect(await first.evaluate((el, before) => el === before, row)).toBe(true);
});

test("search results also scroll continuously and ignore a previous query's delayed page", async ({ page, request }) => {
  await setup(page, request);
  await openAt(page, 150, 1500);
  const search = page.locator("#user-index-search");
  await search.fill("User request 0");
  await expect(page.locator(".navigation-summary")).toHaveText("1000 results");
  await edge(page, "newer");
  await expect(page.locator("#user-message-markers")).toHaveAttribute("data-total-items", "96");
  let release, blocked = false;
  await page.route("**/user-window?**", async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("q") === "User request 0" && Number(url.searchParams.get("offset")) >= 96) {
      blocked = true; await new Promise(resolve => { release = resolve; });
    }
    await route.continue();
  });
  try {
    await edge(page, "newer"); await expect.poll(() => blocked).toBe(true);
    await expect(page.getByRole("status", { name: "Loading later messages", exact: true })).toBeVisible();
    await search.fill("User request 1200");
    await expect(page.locator(".navigation-edge-loading:visible")).toHaveCount(0);
    release(); release = undefined;
    await expect(page.locator(".navigation-summary")).toHaveText("1 result");
    await expect(page.locator(".message-marker")).toHaveCount(1);
    await expect(page.locator(".message-marker")).toContainText("User request 1200");
  } finally { release?.(); }
});

test("live arrivals update totals without replacing the loaded multi-page reading window", async ({ page, request }) => {
  await setup(page, request); await openAt(page, 150, 1500);
  await edge(page, "older");
  await expect(page.locator(".navigation-summary")).toHaveText("97–192 / 1500");
  await edge(page, "newer");
  await expect(page.locator(".navigation-summary")).toHaveText("97–240 / 1500");
  const before = await firstVisible(page);
  const response = await request.post(`${CONTROL_URL}/events`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { id: PAYMENTS, type: "user.message", prefix: "Live arrival", count: 1 } });
  expect(response.ok()).toBe(true);
  await expect(page.locator(".navigation-summary")).toHaveText("97–240 / 1501");
  await expect(page.locator("#user-message-markers")).toHaveAttribute("data-total-items", "144");
  const after = await firstVisible(page);
  expect(after.ordinal).toBe(before.ordinal);
  expect(Math.abs(after.top - before.top)).toBeLessThan(2);
});

test("failed incremental pages retain the reading window and can be retried", async ({ page, request }) => {
  await setup(page, request); const target = await openAt(page, 150, 1500);
  await expect.poll(async () => (await firstVisible(page))?.ordinal).toBe(target);
  let fail = true;
  await page.route("**/user-window?**", route => {
    if (new URL(route.request().url()).searchParams.get("offset") === "96" && fail) {
      fail = false; return route.fulfill({ status: 503, json: { error: "Synthetic failure" } });
    }
    return route.continue();
  });
  await edge(page, "older");
  await expect(page.locator(".navigation-error")).toBeVisible();
  await expect.poll(async () => (await firstVisible(page))?.ordinal).toBe(145);
  await page.locator(".navigation-error").getByRole("button", { name: "Retry" }).click();
  await expect(page.locator(".navigation-error")).toBeHidden();
  await expect.poll(async () => Number(await page.locator("#user-message-markers").getAttribute("data-total-items"))).toBeGreaterThan(48);
  await expect.poll(async () => (await firstVisible(page))?.ordinal).toBe(145);
});

test("a delayed scroll response cannot replace another session's index", async ({ page, request }) => {
  await setup(page, request); await openAt(page, 150, 1500);
  let release;
  await page.route("**/user-window?**", async route => {
    await new Promise(resolve => { release = resolve; }); await route.continue();
  });

  try {
    await edge(page, "older"); await expect.poll(() => typeof release).toBe("function");
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    release(); release = undefined;
    await expect(page.locator("#user-index-panel")).toBeHidden();
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
    await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "0");
  } finally { release?.(); }
});

test("moving across the rail cannot cancel the open Messages panel's first page", async ({ page, request }) => {
  await setup(page, request);
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  await page.route("**/user-window?offset=144&**", async route => {
    entered.resolve();
    await gate.promise;
    await route.continue();
  });
  try {
    await openAt(page, 150, 1500);
    await entered.promise;
    const rail = page.locator("#user-overview"), box = await rail.boundingBox();
    await rail.hover({ position: { x: 2, y: box.height - 2 } });
    await rail.evaluate(() => new Promise(requestAnimationFrame));
    gate.resolve();
    await expect(page.locator(".navigation-summary")).toHaveText("145–192 / 1500");
    await edge(page, "older");
    await expect(page.locator(".navigation-summary")).toHaveText("97–192 / 1500");
  } finally { gate.resolve(); }
});

test.describe("touch message index", () => {
  test.use({ viewport: { width: 390, height: 900 }, isMobile: true, hasTouch: true });
  test("swiping at either edge loads neighboring messages without requiring a scroll delta", async ({ page, request }) => {
    await setup(page, request); await openAt(page, 150, 1500);
    await expect(page.locator(".navigation-summary")).toHaveText("145–192 / 1500");
    const list = page.locator("#user-message-markers"), cdp = await page.context().newCDPSession(page);
    async function swipe(direction) {
      await list.evaluate((element, direction) => { element.scrollTop = direction === "older" ? 0 : element.scrollHeight - element.clientHeight; }, direction);
      const box = await list.boundingBox(), x = box.x + box.width / 2;
      const start = direction === "older" ? box.y + 60 : box.y + box.height - 60;
      const delta = direction === "older" ? 70 : -70;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: start }] });
      for (let step = 1; step <= 4; step++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: start + delta * step / 4 }] });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    try {
      await swipe("older");
      await expect(page.locator(".navigation-summary")).toHaveText("97–192 / 1500");
      await swipe("newer");
      await expect(page.locator(".navigation-summary")).toHaveText("97–240 / 1500");
    } finally { await cdp.detach(); }
  });

  test("cached prepends show loading dots until an active touch can settle", async ({ page, request }) => {
    let reads = 0;
    page.on("request", item => { if (item.url().includes("/user-window?")) reads++; });
    await setup(page, request, 120); await openAt(page, 1, 120);
    await expect(page.locator(".navigation-summary")).toHaveText("1–48 / 120");
    await page.locator("#user-index-close").click();
    await openAt(page, 49, 120);
    await expect(page.locator(".navigation-summary")).toHaveText("49–96 / 120");
    const beforeReads = reads;
    const list = page.locator("#user-message-markers"), cdp = await page.context().newCDPSession(page);
    try {
      const box = await list.boundingBox(), x = box.x + box.width / 2;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: box.y + 40 }] });
      for (let step = 1; step <= 4; step++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: box.y + 40 + step * 20 }] });
      }
      await expect(page.getByRole("status", { name: "Loading earlier messages", exact: true })).toBeVisible();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect(page.locator(".navigation-summary")).toHaveText("1–96 / 120");
      await expect(page.locator(".navigation-edge-loading:visible")).toHaveCount(0);
      expect(reads).toBe(beforeReads);
    } finally { await cdp.detach(); }
  });
});

for (const width of [1440, 390]) for (const direction of ["older", "newer"]) {
  test(`three loading dots appear at the ${direction} edge without shifting rows at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await setup(page, request); await openAt(page, 150, 1500);
    await expect(page.locator(".navigation-summary")).toHaveText("145–192 / 1500");
    let release, entered = false;
    const pending = new Promise(resolve => { release = resolve; });
    const offset = direction === "older" ? "96" : "192";
    await page.route("**/user-window?**", async route => {
      if (new URL(route.request().url()).searchParams.get("offset") !== offset) return route.continue();
      const response = await route.fetch(); entered = true;
      await pending; await route.fulfill({ response });
    });
    try {
      const list = page.locator("#user-message-markers"), bounds = await list.boundingBox();
      await edge(page, direction); await expect.poll(() => entered).toBe(true);
      const loader = page.locator(`.navigation-edge-loading[data-direction="${direction}"]`);
      await expect(loader).toBeVisible();
      await expect(loader.locator("span")).toHaveCount(3);
      await expect(page.locator(`.navigation-edge-loading[data-direction="${direction === "older" ? "newer" : "older"}"]`)).toBeHidden();
      await expect(page.locator(".navigation-busy")).toBeHidden();
      expect(await list.boundingBox()).toEqual(bounds);
      const box = await loader.boundingBox();
      if (direction === "older") expect(Math.abs(box.y - bounds.y)).toBeLessThan(1);
      else expect(Math.abs(box.y + box.height - bounds.y - bounds.height)).toBeLessThan(1);
      await expect(loader.locator("span").first()).toHaveCSS("animation-name", "navigation-dot-pulse");
      const before = await firstVisible(page);
      await page.screenshot({ path: info.outputPath(`${direction}-loading.png`), animations: "disabled" });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(loader.locator("span").first()).toHaveCSS("animation-name", "none");
      release();
      await expect(loader).toBeHidden();
      const after = await firstVisible(page);
      expect(after.ordinal).toBe(before.ordinal);
      expect(Math.abs(after.top - before.top)).toBeLessThan(2);
    } finally { release(); }
  });
}

test("a failed directional load clears the dots and retry shows them again", async ({ page, request }) => {
  await setup(page, request); await openAt(page, 150, 1500);
  await expect(page.locator(".navigation-summary")).toHaveText("145–192 / 1500");
  let releaseFailure, releaseRetry, calls = 0;
  const first = new Promise(resolve => { releaseFailure = resolve; }), next = new Promise(resolve => { releaseRetry = resolve; });
  await page.route("**/user-window?**", async route => {
    if (new URL(route.request().url()).searchParams.get("offset") !== "96") return route.continue();
    calls++;
    if (calls === 1) { await first; await route.fulfill({ status: 503, json: { error: "Synthetic read failure" } }); }
    else { await next; await route.continue(); }
  });
  try {
    const loader = page.getByRole("status", { name: "Loading earlier messages", exact: true });
    await edge(page, "older"); await expect(loader).toBeVisible();
    releaseFailure();
    await expect(page.locator(".navigation-error")).toBeVisible(); await expect(loader).toBeHidden();
    await page.locator(".navigation-error").getByRole("button", { name: "Retry" }).click();
    await expect(loader).toBeVisible(); releaseRetry();
    await expect(page.locator(".navigation-error")).toBeHidden();
    await expect(loader).toBeHidden();
    await expect(page.locator(".navigation-summary")).toHaveText("97–192 / 1500");
  } finally { releaseFailure(); releaseRetry(); }
});
