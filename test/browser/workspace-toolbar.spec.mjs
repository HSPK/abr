import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, MACHINE, PAYMENTS } from "./fixtures.mjs";
import { openMachine, openSidebar, openUserIndex } from "./panels.mjs";

test.setTimeout(60000);

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function login(page, select = true) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  if (select) {
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toHaveAttribute("data-total-items", /[1-9]/);
  }
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) {
  test(`settings panel supports keyboard return without changing the draft at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await login(page);
    const toggle = page.locator("#workspace-menu-toggle");
    const panel = page.locator("#settings-page");
    const returnTarget = width === 390 ? page.locator("#conversation-nav-toggle") : toggle;
    await openSidebar(page);
    await toggle.click();
    await expect(panel).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await page.locator("#theme-toggle").focus();
    await expect(page.locator("#theme-toggle")).toHaveCSS("outline-width", "0px");
    await page.locator("#theme-toggle").click();
    await expect(panel).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: info.outputPath("settings-keyboard.png") });
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(returnTarget).toBeFocused();
    await openSidebar(page);
    await toggle.press("Enter");
    await expect(panel).toBeVisible();
    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(panel).toBeHidden();
    await expect(returnTarget).toBeFocused();
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
}

test("the shared sidebar opens details only on selection and leaves the conversation intact", async ({ page, request }, info) => {
  const searches = [];
  page.on("request", (request) => { if (request.url().includes("/search?")) searches.push(request.url()); });
  await login(page);
  await expect(page.locator("#workspace-tabs [role=tab]")).toHaveCount(0);
  await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#target-title, #target-status, #header-session, #event-search, #search-results, #sessions-heading, #session-count")).toHaveCount(0);
  const dividers = await page.evaluate(() => {
    const left = document.querySelector("#session-panel"), right = document.querySelector("#workspace"), composer = document.querySelector("#message-form");
    const style = getComputedStyle(composer);
    return { split: getComputedStyle(left).borderRightWidth, aligned: left.getBoundingClientRect().right === right.getBoundingClientRect().left,
      top: style.borderTopWidth, right: style.borderRightWidth, bottom: style.borderBottomWidth, left: style.borderLeftWidth, radius: style.borderRadius,
      sameWidth: composer.getBoundingClientRect().width === right.getBoundingClientRect().width };
  });
  expect(dividers).toEqual({ split: "1px", aligned: true, top: "1px", right: "1px", bottom: "1px", left: "1px", radius: "18px", sameWidth: false });
  await page.screenshot({ path: info.outputPath("sessions-toolbar.png") });
  await page.locator("#machines-tab").click();
  await expect(page.locator("#machine-list .machine-row")).toHaveCount(2);
  await expect(page.locator("#sessions-page")).toBeVisible();
  await openMachine(page, MACHINE);
  await expect(page.locator("#sessions-page")).toBeHidden();
  await expect(page.locator("#inspector-toggle")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("machines-toolbar.png") });
  await expect(page.locator("#connect-tab, #connect-page")).toHaveCount(0);
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await page.locator("#machines-tab").press("Home");
  await expect(page.locator("#sessions-tab")).toBeFocused();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#sessions-page")).toBeVisible();
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
  expect(searches).toHaveLength(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390]) {
  test(`filter popup preserves sidebar geometry and contains keyboard focus at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await login(page, false);
    const row = await page.evaluate(() => ["sessions-tab", "filter-toggle", "session-add"].map((id) => {
      const rect = document.getElementById(id).getBoundingClientRect();
      return { left: rect.left, right: rect.right, middle: rect.top + rect.height / 2 };
    }));
    expect(Math.max(...row.map((item) => item.middle)) - Math.min(...row.map((item) => item.middle))).toBeLessThan(1);
    expect(row[0].right).toBeLessThanOrEqual(row[1].left);
    expect(row[1].right).toBeLessThanOrEqual(row[2].left);
    await expect(page.locator("#session-add .icon-compose")).toBeVisible();
    await expect(page.locator("#navigation-rail #session-add")).toHaveCount(0);
    const search = page.getByRole("button", { name: "Global search", exact: true });
    await search.press("Enter");
    await expect(page.locator("#global-search-input")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(search).toBeFocused();
    await expect(search).toHaveCSS("outline-style", "none");
    const highlight = await search.evaluate(el => {
      const style = getComputedStyle(el, "::before");
      return { outline: style.outlineStyle, fill: style.backgroundColor };
    });
    expect(highlight.outline).toBe("none");
    expect(highlight.fill).not.toBe("rgba(0, 0, 0, 0)");
    await page.screenshot({ path: info.outputPath("sidebar-actions.png"), animations: "disabled" });
    const top = await page.locator("#session-list").evaluate((element) => element.getBoundingClientRect().top);
    await page.locator("#filter-toggle").click();
    await expect(page.locator("#registry-options")).toBeVisible();
    expect(await page.locator("#session-list").evaluate((element) => element.getBoundingClientRect().top)).toBe(top);
    await page.locator("#status-filter").click();
    await page.locator('[data-status="working"]').click();
    await expect(page.locator(".session-card")).toHaveCount(1);
    await expect(page.locator("#filter-toggle")).toHaveAttribute("data-active", "true");
    await expect(page.locator("#registry-options")).toBeHidden();
    await page.locator("#filter-toggle").click();
    await page.locator("#reset-filters").focus();
    await page.keyboard.press("Tab");
    await expect(page.locator("#registry-options").getByLabel("Find a filter")).toBeFocused();
    const popup = await page.locator("#registry-options").boundingBox();
    expect(popup.x).toBeGreaterThanOrEqual(0);
    expect(popup.x + popup.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: info.outputPath("session-filters.png") });
    await page.locator("#reset-filters").focus();
    await page.keyboard.press("Escape");
    await expect(page.locator("#registry-options")).toBeHidden();
    await expect(page.locator("#filter-toggle")).toBeFocused();
    await expect(page.locator("#session-browser")).toBeVisible();
    await page.locator("#filter-toggle").click();
    await page.locator("#reset-filters").click();
    await expect(page.locator(".session-card")).toHaveCount(3);
    await page.locator("#navigation-rail > span").last().click();
    await expect(page.locator("#registry-options")).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test("page switches retain the exact draft, input mode and reading anchor while live events arrive", async ({ page, request }) => {
  await control(request, "reset", { history: 1200 });
  await login(page);
  await page.locator("#message").fill("Preserve this draft\nand its target.");
  await page.locator("#input-mode").click();
  await page.locator("#events").hover();
  await page.mouse.wheel(0, -4000);
  await page.waitForTimeout(120);
  const anchor = await page.locator("#events").evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const item = [...element.querySelectorAll("[data-entry-key]")].find((item) => item.getBoundingClientRect().bottom > top + 1);
    return { key: item.dataset.entryKey, top: item.getBoundingClientRect().top, rows: element.dataset.totalRows };
  });
  await openMachine(page, MACHINE);
  await control(request, "events", { type: "user.message", prefix: "A live request while away" });
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("Preserve this draft\nand its target.");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "1");
  const item = page.locator(`[data-entry-key="${anchor.key}"]`);
  await expect(item).toBeVisible();
  expect(Math.abs(await item.evaluate((element) => element.getBoundingClientRect().top) - anchor.top)).toBeLessThan(2);
  await expect(page.locator("#events")).not.toContainText("A live request while away");
  await page.locator("#events").focus();
  await page.keyboard.press("End");
  await expect(page.locator("#events")).toContainText("A live request while away");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("late history responses cannot change a hidden page or its saved reading position", async ({ page, request }) => {
  await control(request, "reset", { history: 1400 });
  let release, intercepted = false;
  await page.route("**/events?**", async (route) => {
    if (intercepted || !new URL(route.request().url()).searchParams.has("before")) { await route.continue(); return; }
    intercepted = true;
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await login(page);
    await page.locator("#events").hover();
    await page.mouse.wheel(0, -1);
    await page.locator("#events").evaluate((element) => { element.scrollTop = 1000 - (element.scrollHeight - element.clientHeight); });
    await expect.poll(() => typeof release).toBe("function");
    const before = await page.locator("#events").evaluate((element) => {
      const top = element.getBoundingClientRect().top;
      const item = [...element.querySelectorAll("[data-entry-key]")].find((item) => item.getBoundingClientRect().bottom > top + 1);
      return { key: item.dataset.entryKey, offset: item.getBoundingClientRect().top - top, count: element.dataset.totalItems };
    });
    await openMachine(page, MACHINE);
    release();
    release = undefined;
    await page.waitForTimeout(100);
    await expect(page.locator("#events")).toHaveAttribute("data-total-items", before.count);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-total-items"))).toBeGreaterThan(Number(before.count));
    const offset = await page.locator(`[data-entry-key="${before.key}"]`).evaluate((element) =>
      element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
    expect(Math.abs(offset - before.offset)).toBeLessThan(2);
  } finally { release?.(); }
});

test("resizing another page does not corrupt the hidden conversation layout", async ({ page, request }) => {
  await control(request, "reset", { navigation: true });
  await login(page);
  await openUserIndex(page);
  await page.getByRole("button", { name: /Jump to user message: User request 2/ }).click();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 2");
  await openMachine(page, MACHINE);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("#session-panel")).toHaveJSProperty("inert", true);
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".user-anchor-active")).toBeVisible();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 2");
  const offset = await page.locator(".user-anchor-active").evaluate((element) =>
    element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
  expect(Math.abs(offset)).toBeLessThan(20);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("prefetched pages stay cached without repainting when the reader has moved away", async ({ page, request }) => {
  await control(request, "reset", { history: 1500 });
  let release, reads = 0, pageLength;
  await page.route("**/events?**", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("before")) { await route.continue(); return; }
    reads++;
    const response = await route.fetch();
    if (reads === 1) {
      pageLength = (await response.json()).events.length;
      await new Promise((resolve) => { release = resolve; });
    }
    await route.fulfill({ response });
  });
  try {
    await login(page);
    const events = page.locator("#events");
    const initial = Number(await events.getAttribute("data-buffered-events"));
    await events.hover();
    await page.mouse.wheel(0, -1);
    await events.evaluate(element => { element.scrollTop = element.clientHeight - element.scrollHeight; });
    await expect.poll(() => typeof release).toBe("function");
    expect(pageLength).toBeGreaterThan(0);
    await events.evaluate(element => { element.scrollTop = element.clientHeight - element.scrollHeight / 2; });
    const prefetched = page.waitForResponse("**/events?before=*");
    release();
    release = undefined;
    await (await prefetched).finished();
    await expect(events).toHaveAttribute("aria-busy", "false");
    await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
    await expect(events).toHaveAttribute("data-buffered-events", String(initial));
    await page.mouse.wheel(0, -1);
    await events.evaluate(element => { element.scrollTop = element.clientHeight - element.scrollHeight; });
    await expect(events).toHaveAttribute("data-buffered-events", String(initial + pageLength));
    expect(reads).toBe(1);
  } finally { release?.(); }
});
