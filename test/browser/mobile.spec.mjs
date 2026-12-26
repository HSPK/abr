import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, MACHINE, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openMachine, openSidebar, openUserIndex, openWorkspaceControls } from "./panels.mjs";

test.use({ isMobile: true, hasTouch: true });

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function login(page, content = "Retry strategy") {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await expect(page.locator("#app")).toBeVisible();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await expect(page.locator("#events")).toContainText(content);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("mobile Stop waits for confirmation and preserves the draft", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const stop = page.getByRole("button", { name: "Interrupt session" });
  const dialog = page.getByRole("dialog", { name: "Stop current task?" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const confirm = dialog.getByRole("button", { name: "Stop", exact: true });
  const draft = page.locator("#message");
  await draft.fill("Keep this draft.");
  await stop.tap();
  await expect(cancel).toBeFocused();
  await expect(confirm).toBeInViewport({ ratio: 1 });
  const bounds = await dialog.getByRole("button").evaluateAll(buttons => buttons.map(button => {
    const { top, bottom } = button.getBoundingClientRect();
    return { top, bottom };
  }));
  expect(bounds[0]).toEqual(bounds[1]);
  expect((await dialog.boundingBox()).width).toBeLessThan(300);
  await page.screenshot({ path: info.outputPath("stop-confirmation.png"), fullPage: true, animations: "disabled" });
  await cancel.tap();
  await expect(dialog).toBeHidden();
  await expect(draft).toHaveValue("Keep this draft.");
  await stop.tap();
  await expect(dialog).toBeVisible();
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await confirm.tap();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await control(request, "commands")).commands).toEqual([
    expect.objectContaining({ kind: "interrupt", sessionId: PAYMENTS, generation: "generation-1" }),
  ]);
  await expect(draft).toHaveValue("Keep this draft.");
});

test("mobile Stop dismisses stale confirmations when the task ends or the generation changes", async ({ page, request }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await login(page);
  const dialog = page.getByRole("dialog", { name: "Stop current task?" });
  for (const patch of [{ generation: "generation-2" }, { activity: "idle" }]) {
    await page.locator("#interrupt").tap();
    await expect(dialog).toBeVisible();
    await control(request, "session", { id: PAYMENTS, patch });
    await expect(dialog).toBeHidden();
  }
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("mobile retains touch navigation, an inset composer and message markers", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  for (const width of [360, 390, 430, 768]) {
    await page.setViewportSize({ width, height: 844 });
    const bounds = await page.evaluate(() => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
      return {
        headerCount: document.querySelectorAll(".conversation-heading").length, headerHeight: rect(".conversation-heading").height, events: rect("#events").height,
        composer: rect(".composer").height, overflow: document.documentElement.scrollWidth > innerWidth,
        controls: ["#conversation-nav-toggle", "#interrupt"].map((selector) => ({ width: rect(selector).width, height: rect(selector).height })),
        inputFont: parseFloat(getComputedStyle(document.querySelector("#message")).fontSize),
        inputOutline: getComputedStyle(document.querySelector("#message")).outlineWidth,
      };
    });
    expect(bounds.headerCount).toBe(1);
    expect(bounds.headerHeight).toBeLessThanOrEqual(58);
    expect(bounds.events).toBeGreaterThan(560);
    expect(bounds.composer).toBeLessThanOrEqual(165);
    expect(bounds.overflow).toBe(false);
    expect(bounds.inputFont).toBeGreaterThanOrEqual(16);
    expect(bounds.inputOutline).toBe("0px");
    for (const button of bounds.controls) { expect(button.width).toBeGreaterThanOrEqual(34); expect(button.height).toBeGreaterThanOrEqual(44); }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
  await expect(page.locator("#target-title, #target-status, #event-search")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("mobile-conversation.png") });
  await openWorkspaceControls(page);
  await expect(page.locator("#settings-page")).toBeVisible();
  await expect(page.locator("#connection-origin")).toContainText("127.0.0.1");
  await expect(page.locator("#connection-latency")).toContainText("WebSocket latency");
  await expect(page.locator("#transport-status")).toHaveText("HTTP · Not encrypted in transit");
  await page.locator("#theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({ path: info.outputPath("mobile-controls-dark.png") });
  await page.getByRole("button", { name: "Close settings" }).click();
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-dialog")).toBeVisible();
  await page.locator("#inspector-close").click();
  await expect(page.getByRole("button", { name: "Session actions", exact: true })).toBeFocused();
});

test("mobile message navigation survives toolbar page switches", async ({ page, request }, info) => {
  await control(request, "reset", { navigation: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Turn 3 detail 349");
  await openUserIndex(page);
  await expect(page.locator("#user-message-rail")).toBeVisible();
  const marker = page.getByRole("button", { name: "Jump to user message: User request 1" });
  await expect(marker).toBeVisible();
  expect(await marker.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: info.outputPath("mobile-user-index.png") });
  await marker.tap();
  await expect(page.locator("#user-message-rail")).not.toHaveClass(/is-open/);
  await expect(page.locator("#user-message-rail")).toBeVisible();
  await expect(page.locator(".user-anchor-active")).toContainText("User request 1");
  await expect(page.locator(".user-anchor-active")).toHaveCSS("margin", "0px");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  const oldCount = await page.locator("#events").getAttribute("data-total-items");
  await openMachine(page, MACHINE);
  await expect(page.locator("#machines-page")).toBeVisible();
  await expect(page.locator("#sessions-page")).toBeHidden();
  await expect(page.locator("#connect-tab")).toHaveCount(0);
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toBeVisible();
  expect(await page.locator("#events").getAttribute("data-total-items")).toBe(oldCount);
  await expect(page.locator(".user-anchor-active")).toContainText("User request 1");
  await expect(page.locator("#event-search, #search-results")).toHaveCount(0);
});

test("keyboard paging keeps working when focused user markers leave the virtual window", async ({ page, request }, info) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await control(request, "reset", { smoothHistory: 200 });
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, "End 0199.");
  let jumpReads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/events") && url.searchParams.has("after") && url.searchParams.get("limit") === "80") jumpReads++;
  });
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "200");
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.locator("#message").fill("Keep the selected draft while browsing the index.");
  const historyTop = await page.locator("#events").evaluate((element) => element.scrollTop);
  await openUserIndex(page);
  const index = page.locator("#user-message-markers");
  const rail = page.locator("#user-message-rail");
  await expect(rail).toHaveClass(/is-open/);
  await expect(index.locator('[data-user-ordinal="200"]')).toBeInViewport();
  const firstVisible = () => index.evaluate(list => {
    const top = list.getBoundingClientRect().top;
    const row = [...list.querySelectorAll(".message-marker")].find(el => el.getBoundingClientRect().bottom > top + 1);
    return Number(row?.dataset.userOrdinal);
  });
  const initialOrdinal = await firstVisible();
  await page.keyboard.press("Tab");
  await expect(page.locator(".message-marker:focus")).toHaveCount(1);
  expect(await firstVisible()).toBe(initialOrdinal);
  // Prepending a page changes scrollTop even when the same row stays in view.
  for (let count = 0; count < 4; count++) {
    const previous = await firstVisible();
    await page.keyboard.press("PageUp");
    await expect.poll(firstVisible).toBeLessThan(previous);
    await expect.poll(() => rail.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
  await expect(index).toBeFocused();
  await expect(index).toHaveAttribute("tabindex", "-1");
  await expect(index).toHaveCSS("outline-style", "none");
  expect(await page.locator(".message-marker").count()).toBeLessThanOrEqual(60);
  await page.screenshot({ path: info.outputPath("keyboard-index-paging.png") });
  const previous = await firstVisible();
  await page.keyboard.press("PageDown");
  await expect.poll(firstVisible).toBeGreaterThan(previous);
  await page.keyboard.press("Home");
  await expect.poll(firstVisible).toBeLessThan(previous);
  await page.keyboard.press("End");
  await expect.poll(() => index.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThan(1);
  await expect(index).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(rail).not.toHaveClass(/is-open/);
  await expect(page.locator("#user-overview")).toBeFocused();
  await expect(page.locator("#user-overview")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(page.locator("#user-overview")).toHaveCSS("border-radius", "0px");
  await page.screenshot({ path: info.outputPath("focused-mobile-rail.png"), animations: "disabled" });
  await expect(page.locator("#message")).toHaveValue("Keep the selected draft while browsing the index.");
  expect(await page.locator("#events").evaluate((element) => element.scrollTop)).toBe(historyTop);
  expect(jumpReads).toBe(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("mobile composer adapts to keyboard-sized viewports and keeps generation-bound drafts", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.locator("#message").fill("A multiline instruction\nthat must remain bound\nto this session.");
  await page.setViewportSize({ width: 390, height: 400 });
  await expect.poll(() => page.locator("#message-form").evaluate((element) => element.getBoundingClientRect().bottom), { timeout: 1000 }).toBeLessThanOrEqual(400);
  const metrics = await page.evaluate(() => ({
    sendBottom: document.querySelector("#message-form").getBoundingClientRect().bottom,
    height: innerHeight,
    timelineHeight: document.querySelector("#events").clientHeight,
    pageHeight: document.body.getBoundingClientRect().height,
  }));
  expect(metrics.sendBottom).toBeLessThanOrEqual(metrics.height);
  expect(metrics.timelineHeight).toBeGreaterThan(170);
  expect(metrics.pageHeight).toBeLessThanOrEqual(metrics.height);
  await openSidebar(page);
  await expect(page.locator("#workspace-pages")).toHaveAttribute("inert", "");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("");
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("A multiline instruction\nthat must remain bound\nto this session.");
  await expect(page.locator("#workspace-pages")).not.toHaveAttribute("inert", "");
});

async function mockVisualViewport(page, width, height, visualHeight = height) {
  await page.setViewportSize({ width, height });
  await page.addInitScript(({ width, height }) => {
    const viewport = new EventTarget();
    const state = { width, height, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 };
    Object.defineProperties(viewport, {
      width: { get: () => state.width },
      height: { get: () => state.height },
      offsetTop: { get: () => state.offsetTop },
      offsetLeft: { get: () => state.offsetLeft },
      pageTop: { get: () => state.pageTop },
      pageLeft: { get: () => state.pageLeft },
      scale: { get: () => state.scale },
    });
    Object.defineProperty(window, "visualViewport", { configurable: true, get: () => viewport });
    window.__setMockVisualViewport = (next) => {
      Object.assign(state, next);
      viewport.dispatchEvent(new Event("resize"));
      viewport.dispatchEvent(new Event("scroll"));
    };
  }, { width, height: visualHeight });
}

test("portrait tools leave the composer and messages usable above the keyboard", async ({ page }, info) => {
 await mockVisualViewport(page, 390, 844);
 await login(page);
 await page.locator("#message-panel-choice").tap();
 await page.getByRole("menuitem", { name: "Plan", exact: true }).tap();
 const tools = page.locator("#session-tools-panel");
 const grip = page.getByRole("separator", { name: "Resize session tools" });
 await grip.press("End");
 const expanded = await tools.boundingBox();
 await page.locator("#message").fill("Typing with a panel open");
 await page.evaluate(() => window.__setMockVisualViewport({ height: 420 }));
 await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "true");
 await expect.poll(async () => (await tools.boundingBox()).height).toBeLessThan(expanded.height);
 await expect.poll(() => page.locator("#message-form").evaluate(el => visualViewport.height - el.getBoundingClientRect().bottom)).toBe(4);
 expect((await page.locator("#events").boundingBox()).height).toBeGreaterThan(50);
 await expect(grip).toHaveAttribute("aria-orientation", "horizontal");
 await page.screenshot({ path: info.outputPath("portrait-keyboard.png"), fullPage: true });
 await page.evaluate(() => window.__setMockVisualViewport({ height: 844 }));
 await expect.poll(() => tools.boundingBox()).toEqual(expanded);
 await expect(page.locator("#message")).toHaveValue("Typing with a panel open");
});

for (const { width, height, top, bottomInset, visual, inner = height, available = height } of [
  { width: 402, height: 874, top: 62, bottomInset: 34, visual: 812, inner: 812 },
  { width: 402, height: 812, top: 62, bottomInset: 34, visual: 812 },
  { width: 390, height: 844, top: 0, bottomInset: 34, visual: 785, inner: 785, available: 785 },
  { width: 844, height: 390, top: 0, bottomInset: 21, visual: 369, available: 369 },
]) test(`standalone phone fits ${width}x${height} without clipping controls`, async ({ page, browserName }, info) => {
  // WebKit can report a short layout on launch, or reserve space outside the visual viewport.
  await mockVisualViewport(page, width, height, visual);
  await page.addInitScript(({ top, bottomInset, inner }) => {
    Object.defineProperty(navigator, "standalone", { value: true });
    Object.defineProperty(window, "innerHeight", { value: inner, configurable: true });
    const insets = new CSSStyleSheet();
    insets.replaceSync(`:root:not([data-keyboard-open="true"]) { --canvas-bottom: ${bottomInset}px; } :root { --canvas-top: ${top}px; }`);
    document.adoptedStyleSheets.push(insets);
  }, { top, bottomInset, inner });
  await page.emulateMedia({ colorScheme: "dark" });
  await login(page);
  const form = page.locator("#message-form");
  const bottom = locator => locator.evaluate(el => el.getBoundingClientRect().bottom);
  const checkDrawer = async (name) => {
    await openSidebar(page);
    const panel = page.locator("#session-panel");
    await expect(panel).toHaveCSS("transform", "none");
    if (browserName === "chromium") await page.screenshot({ path: info.outputPath(`${name}.png`) });
    await expect.poll(() => bottom(panel)).toBe(available);
    expect(await bottom(page.locator("#workspace-menu-toggle"))).toBe(available - bottomInset);
    await page.locator("#session-pin").tap();
    await expect(panel).toBeHidden();
  };
  await checkDrawer("standalone-start");
  expect(await bottom(form)).toBe(available - bottomInset);
  await expect(form).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#interrupt")).toBeInViewport({ ratio: 1 });
  await page.locator("#message").tap();
  await page.locator("#message").fill("Keep the send button visible");
  await page.evaluate(height => window.__setMockVisualViewport({ height }), Math.round(available / 2));
  await expect.poll(() => form.evaluate(el => visualViewport.height - el.getBoundingClientRect().bottom)).toBe(4);
  await page.locator("#message").blur();
  await page.evaluate(height => window.__setMockVisualViewport({ height }), visual);
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "false");
  await expect.poll(() => bottom(form)).toBe(available - bottomInset);
  await expect(form).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#send")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#model-settings")).toBeInViewport({ ratio: 1 });
  if (browserName === "chromium") await page.screenshot({ path: info.outputPath("standalone-composer.png") });
  await page.locator("#model-settings").tap();
  await expect(page.locator(".model-popover")).toBeVisible();
  await page.keyboard.press("Escape");
  await checkDrawer("standalone-restored");
  await page.locator("#send").tap();
  await expect(page.locator("#message")).toHaveValue("");
  await page.evaluate(height => {
    Object.defineProperty(window, "innerHeight", { value: height });
    window.__setMockVisualViewport({ height });
  }, height);
  await expect.poll(() => bottom(form)).toBe(height - bottomInset);
});

test("Home Screen composer clears rounded corners and stays tappable when both JS heights shrink", async ({ page }, info) => {
  await mockVisualViewport(page, 402, 874, 812);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { value: true });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      :root { --canvas-top: 62px; clip-path: inset(0 round 58px); }
      :root:not([data-keyboard-open="true"]) { --canvas-bottom: 34px; }
    `);
    document.adoptedStyleSheets.push(sheet);
  });
  await login(page);
  const form = page.locator("#message-form");
  const gap = () => form.evaluate(el => 874 - el.getBoundingClientRect().bottom);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.screenshot({ path: info.outputPath("home-screen.png") });
  expect(await gap()).toBe(34);
  await page.locator("#message").tap();
  await page.locator("#message").fill("输入法测试");
  await page.evaluate(() => {
    const keyboard = document.createElement("div");
    keyboard.id = "mock-keyboard";
    keyboard.style.cssText = "position:fixed;inset:460px 0 0;z-index:999;background:#ddd";
    document.body.append(keyboard);
    Object.defineProperty(window, "innerHeight", { value: 415, configurable: true });
    window.__setMockVisualViewport({ height: 415, offsetTop: 45, pageTop: 45 });
  });
  const keyboard = page.locator("#mock-keyboard");
  await expect.poll(() => form.evaluate(el =>
    document.getElementById("mock-keyboard").getBoundingClientRect().top - el.getBoundingClientRect().bottom)).toBe(4);
  await page.screenshot({ path: info.outputPath("home-screen-keyboard.png") });
  await page.locator("#send").tap();
  await expect(page.locator("#message")).toHaveValue("");
  await keyboard.evaluate(el => {
    el.remove();
    Object.defineProperty(window, "innerHeight", { value: 812 });
    window.__setMockVisualViewport({ height: 812 });
  });
  await expect.poll(gap).toBe(34);
  await expect(page.locator("#model-settings")).toBeInViewport({ ratio: 1 });
});

test("phone model picker waits for search and fits above the keyboard and below the safe area", async ({ page, request }, info) => {
  await mockVisualViewport(page, 402, 874);
  await page.emulateMedia({ colorScheme: "dark" });
  const models = Array.from({ length: 12 }, (_, i) => ({ id: `model-${i}`, name: `Model ${i}` }));
  models[2] = {
    id: "gpt-fixture", name: "Fixture model", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    contextTiers: [{ id: "default", contextWindowTokens: 400000 }, { id: "long_context", contextWindowTokens: 1050000 }],
  };
  await control(request, "session", { id: PAYMENTS, patch: { models, reasoningEffort: "high", contextTier: "long_context" } });
  await login(page);
  await page.evaluate(() => document.documentElement.style.setProperty("--canvas-top", "62px"));
  await page.locator("#message").fill("Keep my draft");
  const picker = page.locator(".model-popover"), trigger = page.locator("#model-settings");
  await trigger.tap();
  const search = picker.getByRole("searchbox");
  await expect(picker).toBeFocused();
  await expect(picker.locator(".model-option")).toHaveCount(models.length);
  await expect(picker.getByRole("radio", { name: "max", exact: true })).toBeInViewport({ ratio: 1 });
  await search.tap();
  await expect(search).toBeFocused();
  await page.evaluate(() => window.__setMockVisualViewport({ height: 450 }));
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "true");
  await expect.poll(async () => (await picker.boundingBox()).y).toBeGreaterThanOrEqual(70);
  const box = await picker.boundingBox();
  expect(box.y + box.height).toBeLessThanOrEqual((await trigger.boundingBox()).y);
  await expect(picker.getByRole("radio", { name: "max", exact: true })).toBeInViewport({ ratio: 1 });
  await expect(picker.locator(".model-option[aria-pressed=true]")).toBeInViewport({ ratio: 1 });
  await expect(picker.getByRole("radio", { name: "high", exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("model-keyboard.png"), animations: "disabled" });
  await page.evaluate(() => window.__setMockVisualViewport({ height: 415 }));
  await expect.poll(async () => (await picker.boundingBox()).y).toBeGreaterThanOrEqual(70);
  await expect(picker.locator(".model-option[aria-pressed=true]")).toBeInViewport({ ratio: 1 });
  await expect(picker.getByRole("radio", { name: "high", exact: true })).toBeInViewport({ ratio: 1 });
  await search.fill("Model 11");
  await expect(picker.locator(".model-option")).toHaveText("Model 11");
  await search.fill("");
  await picker.getByRole("radio", { name: "max", exact: true }).check();
  await page.evaluate(() => window.__setMockVisualViewport({ height: 874 }));
  await expect(picker.getByRole("radio", { name: "max", exact: true })).toBeChecked();
  await expect(picker.getByRole("radio", { name: "1.05M", exact: true })).toBeChecked();
  await picker.locator("#usage-toggle").tap();
  await expect(page.locator("#usage-back")).toBeFocused();
  await page.locator("#usage-back").tap();
  await expect(picker.locator("#usage-toggle")).toBeFocused();
  await expect(page.locator("#message")).toHaveValue("Keep my draft");
});

test("phone keyboard keeps the composer and live tail together without resizing the action row", async ({ page, request }) => {
  await mockVisualViewport(page, 402, 874);
  await control(request, "reset", { smoothHistory: 75 });
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await login(page, "Response 0074");
  const form = page.locator("#message-form");
  const idle = await form.boundingBox();
  const background = await form.evaluate(el => getComputedStyle(el).backgroundColor);
  await page.locator("#message").fill("怎么优化？");
  await page.evaluate(() => window.__setMockVisualViewport({ height: 415 }));
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "true");
  const active = await form.boundingBox();
  expect(active.height).toBe(idle.height);
  expect(415 - active.y - active.height).toBe(4);
  await expect(form).toHaveCSS("background-color", background);
  await expect.poll(async () => (await page.locator("#send").boundingBox()).height).toBeGreaterThanOrEqual(44);
  const tail = page.locator("#events .markdown").last();
  await expect.poll(async () => {
    const box = await tail.boundingBox();
    return Math.abs(active.y - box.y - box.height - 20);
  }).toBeLessThan(1);
  await page.evaluate(() => window.__setMockVisualViewport({ height: 874 }));
  await expect.poll(() => form.boundingBox()).toEqual(idle);
  await expect(page.locator("#message")).toHaveValue("怎么优化？");
});

test("iPad landscape tracks visualViewport keyboard shrink and pan without bottom blank space", async ({ page, request }) => {
  await mockVisualViewport(page, 1180, 820);
  await control(request, "reset", { smoothHistory: 30 });
  await login(page, "Response 0029");
  await expect(page.locator("html")).toHaveAttribute("data-compact", "false");
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "false");
  expect(await page.locator("#message").evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);

  const events = page.locator("#events");
  await events.evaluate(async el => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -180 }));
    el.scrollTop = -180;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: 148 }));
    el.scrollTop = -32;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const gap = () => events.getByText("Response 0029", { exact: true }).evaluate(el =>
    document.getElementById("message-form").getBoundingClientRect().top - el.getBoundingClientRect().bottom);
  expect(await events.evaluate(el => el.scrollTop)).toBe(-32);
  const initialGap = await gap();
  const grip = page.getByRole("separator", { name: "Resize message input" });
  const initialHeight = Number(await grip.getAttribute("aria-valuenow"));
  await grip.press("Shift+ArrowUp");
  await expect(grip).toHaveAttribute("aria-valuenow", String(initialHeight + 40));
  await expect.poll(async () => Math.abs(await gap() - initialGap)).toBeLessThanOrEqual(1);
  await grip.press("Shift+ArrowDown");
  await expect(grip).toHaveAttribute("aria-valuenow", String(initialHeight));
  await expect.poll(async () => Math.abs(await gap() - initialGap)).toBeLessThanOrEqual(1);
  await page.locator("#message").focus();
  await page.evaluate(() => window.__setMockVisualViewport({ height: 550 }));
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "true");
  await expect.poll(async () => Math.abs(await gap() - initialGap)).toBeLessThanOrEqual(1);
  await page.evaluate(() => window.__setMockVisualViewport({ height: 410, offsetTop: 410, pageTop: 410 }));
  await expect.poll(() => page.locator("body").evaluate(el => el.clientHeight)).toBe(410);
  await expect.poll(async () => Math.abs(await gap() - initialGap)).toBeLessThanOrEqual(1);
  const openMetrics = await page.evaluate(() => {
    const bodyRect = document.body.getBoundingClientRect();
    const composerRect = document.querySelector("#message-form").getBoundingClientRect();
    const eventsRect = document.querySelector("#events").getBoundingClientRect();
    return {
      position: getComputedStyle(document.body).position,
      viewportHeight: document.documentElement.style.getPropertyValue("--viewport-height"),
      viewportTop: document.documentElement.style.getPropertyValue("--viewport-top"),
      bodyTop: Math.round(bodyRect.top),
      bodyHeight: Math.round(bodyRect.height),
      bodyBottom: Math.round(bodyRect.bottom),
      gapBelowComposer: Math.round(bodyRect.bottom - composerRect.bottom),
      eventsHeight: Math.round(eventsRect.height),
    };
  });
  expect(openMetrics.position).toBe("fixed");
  expect(openMetrics.viewportHeight).toBe("410px");
  expect(openMetrics.viewportTop).toBe("410px");
  expect(openMetrics.bodyTop).toBe(410);
  expect(openMetrics.bodyHeight).toBe(410);
  expect(openMetrics.bodyBottom).toBe(820);
  expect(openMetrics.gapBelowComposer).toBeLessThanOrEqual(16);
  expect(openMetrics.eventsHeight).toBeGreaterThan(120);

  await page.evaluate(() => window.__setMockVisualViewport({ height: 230, offsetTop: 590, pageTop: 590 }));
  const rail = page.locator("#session-panel"), tabs = page.locator("#workspace-tabs"), settings = page.getByRole("button", { name: "Settings", exact: true });
  await expect.poll(async () => (await rail.boundingBox()).height).toBe(230);
  const bounds = await rail.boundingBox(), tabBox = await tabs.boundingBox(), settingsBox = await settings.boundingBox();
  expect(tabBox.y + tabBox.height).toBeLessThanOrEqual(settingsBox.y);
  expect(settingsBox.y + settingsBox.height).toBeLessThanOrEqual(bounds.y + bounds.height);
  await page.locator("#connections-tab").scrollIntoViewIfNeeded();
  expect(await tabs.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  expect(await settings.boundingBox()).toEqual(settingsBox);

  // Simulate iPadOS keyboard dismissal with a stale positive offsetTop.
  await page.evaluate(() => window.__setMockVisualViewport({ height: 820, offsetTop: 260, pageTop: 260 }));
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "false");
  const closedMetrics = await page.evaluate(() => ({
    bodyTop: Math.round(document.body.getBoundingClientRect().top),
    bodyHeight: Math.round(document.body.getBoundingClientRect().height),
  }));
  expect(closedMetrics).toEqual({ bodyTop: 0, bodyHeight: 820 });
  // Even a small upward scroll switches back to anchoring the visible text, not the composer.
  await events.evaluate(async el => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -16 }));
    el.scrollTop -= 16;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const anchor = await events.evaluate(el => {
    const top = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll(".event[data-entry-key]")].find(node => node.getBoundingClientRect().top >= top);
    return { key: row.dataset.entryKey, offset: row.getBoundingClientRect().top - top };
  });
  await page.locator("#message").focus();
  await page.evaluate(() => window.__setMockVisualViewport({ height: 550, offsetTop: 0 }));
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-open", "true");
  await expect.poll(() => events.locator(`[data-entry-key="${anchor.key}"]`).evaluate((el, before) =>
    Math.abs(el.getBoundingClientRect().top - document.getElementById("events").getBoundingClientRect().top - before), anchor.offset)).toBeLessThanOrEqual(1);
});

test("websocket changes trigger sync immediately, and idle browsers do not poll", async ({ page, request }) => {
  const changes = [];
  page.on("websocket", (socket) => socket.on("framereceived", (frame) => {
    const value = JSON.parse(String(frame.payload));
    if (value.type === "changed") changes.push(value);
  }));
  await login(page);
  const reads = [];
  page.on("request", (request) => { if (request.method() === "GET" && /\/api\/sessions/.test(request.url())) reads.push(request.url()); });
  await page.waitForTimeout(300);
  const settled = reads.length;
  await page.waitForTimeout(2200);
  expect(reads.length).toBe(settled);
  const started = Date.now();
  await control(request, "events", { type: "assistant.message", prefix: "Pushed without polling" });
  await expect(page.locator("#events")).toContainText("Pushed without polling", { timeout: 1500 });
  expect(Date.now() - started).toBeLessThan(1500);
  expect(changes.some((frame) => frame.events)).toBe(true);
  const count = reads.length;
  await control(request, "events", { id: DOCS, type: "assistant.message", prefix: "Unrelated session output" });
  await page.waitForTimeout(400);
  expect(reads.length).toBe(count);
});

test("websocket reconnect catches missed events without losing the reading context or draft", async ({ page, request }) => {
  let transport;
  await page.routeWebSocket("**/bridge/browser", (socket) => {
    transport = socket;
    socket.connectToServer();
  });
  await login(page);
  await page.locator("#message").fill("Keep this draft");
  transport.close({ code: 1012, reason: "Fixture restart" });
  await control(request, "events", { type: "user.message", prefix: "Received during reconnect" });
  await expect(page.locator("#events")).toContainText("Received during reconnect");
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("notifications during an in-flight catchup cannot leave the browser behind", async ({ page, request }) => {
  await login(page);
  let delayed = false, started = false;
  await page.route("**/sync?**", async (route) => {
    if (delayed) { await route.continue(); return; }
    delayed = true;
    const response = await route.fetch();
    started = true;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({ response });
  });
  await control(request, "events", { prefix: "First push" });
  await expect.poll(() => started).toBe(true);
  await control(request, "events", { prefix: "Second push during catchup" });
  await expect(page.locator("#events")).toContainText("First push");
  await expect(page.locator("#events")).toContainText("Second push during catchup");
  expect(await page.locator("#events [data-entry-key]").evaluateAll((nodes) => new Set(nodes.map((node) => node.dataset.entryKey)).size)).toBe(await page.locator("#events [data-entry-key]").count());
});
