import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("sidebar close button leaves room before the brand after touch and keyboard open", async ({ page }, info) => {
  await login(page);
  await page.locator("#conversation-nav-toggle").tap();
  const pin = page.getByRole("button", { name: "Close sidebar" });
  await expect(page.locator("#session-panel")).toHaveCSS("transform", "none");
  const highlight = () => pin.evaluate(el => getComputedStyle(el, "::before").backgroundColor);
  expect(await highlight()).toBe("rgba(0, 0, 0, 0)");
  await page.keyboard.press("Tab");
  await expect(pin).toBeFocused();
  expect(await highlight()).not.toBe("rgba(0, 0, 0, 0)");
  const brand = page.locator("#navigation-rail").getByText("erga", { exact: true });
  const [button, text] = await Promise.all([pin.boundingBox(), brand.boundingBox()]);
  expect(text.x - button.x - button.width).toBeGreaterThanOrEqual(6);
  await page.screenshot({ path: info.outputPath("sidebar-brand-focus.png"), animations: "disabled" });
  await pin.tap();
  await expect(page.locator("#session-panel")).toBeHidden();
});

async function searchSidebar(page) {
  const tab = page.locator("#sessions-tab");
  const box = await tab.boundingBox();
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 20, y: box.y + 16 }] });
  const item = page.getByRole("menuitem", { name: "Search sessions" });
  await expect(item).toBeVisible();
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
  await expect(tab).toHaveAttribute("aria-expanded", "true");
  await item.tap();
  await expect(page.locator("#session-search")).toBeFocused();
}

for (const width of [390, 320]) test(`tapping the session title edits in place beside the panel menu at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await login(page);
  const title = page.locator(".conversation-heading input");
  const menu = page.locator("#message-panel-choice");
  const geometry = () => Promise.all([title, menu, page.locator(".conversation-status"), page.locator("#session-actions-toggle")].map(el => el.boundingBox()));
  const before = await geometry();
  const truncated = await title.evaluate(el => el.scrollWidth > el.clientWidth);
  const titleGap = before[1].x - before[0].x - before[0].width;
  expect(titleGap).toBeCloseTo(4, 1);
  expect(before[0].height).toBeCloseTo(44, 1);
  await title.tap({ position: { x: 18, y: 20 } });
  await expect(title).toBeFocused();
  expect(await title.evaluate(el => getComputedStyle(el.parentElement, "::after").borderBottomWidth)).toBe("0px");
  expect(await geometry()).toEqual(before);
  await title.fill("Long mobile session title ".repeat(6));
  expect(await title.inputValue()).toHaveLength(128);
  expect(await geometry()).toEqual(before);
  await page.screenshot({ path: info.outputPath("editing-title.png"), animations: "disabled" });
  await menu.tap();
  await expect(page.getByRole("menu", { name: "Choose session panel" })).toBeVisible();
  await expect(title).not.toBeFocused();
  await expect(title).toBeEnabled();
  await expect(title).toHaveValue("Long mobile session title ".repeat(6).slice(0, 128).trim());
  const after = await geometry();
  expect(after[0]).toEqual({ ...before[0], width: expect.any(Number) });
  if (truncated) expect(after[0].width).toBeCloseTo(before[0].width, 1);
  else expect(after[0].width).toBeGreaterThan(before[0].width);
  expect(after[1].x).toBeCloseTo(after[0].x + after[0].width + 4, 1);
  expect(after[3]).toEqual(before[3]);
});

test("tablet sidebar fills the safe area and fades only edges with more sessions", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1194, height: 824 });
  await control(request, "reset", { manySessions: 60, projectGroups: 5 });
  await login(page);
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--canvas-top", "32px");
    document.documentElement.style.setProperty("--canvas-bottom", "24px");
  });
  const panel = page.locator("#session-panel");
  const bounds = await panel.boundingBox();
  expect(bounds.y).toBe(0);
  expect(bounds.height).toBe(824);
  expect((await page.locator(".sidebar-brand").boundingBox()).y).toBe(32);
  for (const selector of ["#workspace-menu-toggle", "#message-form"]) {
    const rect = await page.locator(selector).boundingBox();
    expect(rect.y + rect.height).toBe(800);
  }
  const search = page.locator("#session-search");
  const group = await page.locator("#sessions-tab").boundingBox();
  expect((await search.boundingBox()).y).toBeCloseTo(group.y, 1);
  expect(group.height).toBe(36);
  await expect(panel.locator(".session-card").first()).toHaveCSS("height", "32px");
  const list = page.locator("#session-browser .registry-scroll");
  const mask = () => list.evaluate(el => getComputedStyle(el).maskImage);
  await list.evaluate(el => { el.scrollTop = 0; });
  await expect.poll(mask).toMatch(/linear-gradient.* 0px, .*calc\(100% - /);
  await list.evaluate(el => { el.scrollTop = 131; });
  await expect.poll(mask).toMatch(/linear-gradient.* [1-9]\d*px, .*calc\(100% - /);
  await page.screenshot({ path: info.outputPath("tablet-scroll.png"), animations: "disabled" });
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect.poll(mask).toMatch(/linear-gradient.* [1-9]\d*px, .* 100%,/);
  await searchSidebar(page);
  await search.fill("Payments API");
  const field = search.locator("..");
  await expect(field).toHaveCSS("height", "26px");
  const textSize = await search.evaluate(el => {
    const style = getComputedStyle(el);
    return parseFloat(style.fontSize) * new DOMMatrix(style.transform).a;
  });
  expect(textSize).toBe(13);
  expect((await search.boundingBox()).height).toBeCloseTo(group.height, 1);
  await expect(list).toHaveCSS("mask-image", "none");
  await expect(list.locator(".session-card")).toHaveCount(1);
});

test("landscape tablet slides the whole sidebar together, including Projects and the brand", async ({ page }) => {
  await page.setViewportSize({ width: 1194, height: 834 });
  await login(page);
  const panel = page.locator("#session-panel");
  for (const reducedMotion of ["no-preference", "reduce"]) {
    await page.emulateMedia({ reducedMotion });
    const sample = await panel.evaluate(el => {
      const positions = () => [el, el.querySelector("#sessions-tab"), el.querySelector(".sidebar-brand")].map(item => item.getBoundingClientRect().x);
      const start = positions();
      document.getElementById("session-pin").click();
      const slide = el.getAnimations().find(animation => animation.transitionProperty === "transform");
      slide.pause();
      slide.currentTime = slide.effect.getTiming().duration / 2;
      const offsets = positions().map((x, index) => x - start[index]);
      slide.finish();
      return { offsets, width: el.offsetWidth };
    });
    expect(sample.offsets[0]).toBeLessThan(0);
    expect(sample.offsets[0]).toBeGreaterThan(-sample.width);
    for (const offset of sample.offsets) expect(offset).toBeCloseTo(sample.offsets[0], 1);
    await expect(panel).toBeHidden();
    await page.locator("#sidebar-trigger").tap();
    await expect(panel).toHaveCSS("transform", "none");
  }
});

test("tablet group taps preserve the workspace size and do not switch the draft", async ({ page }) => {
  await page.setViewportSize({ width: 1194, height: 834 });
  await login(page);
  const sessions = page.locator("#sessions-tab"), panel = page.locator("#session-panel");
  await page.locator("#message").fill("Keep this draft");
  const history = page.locator(".history-panel"), before = await history.boundingBox();
  await sessions.tap();
  await expect(sessions).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toBeVisible();
  expect(await history.boundingBox()).toEqual(before);
  await sessions.tap();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).tap();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).tap();
  await expect(page.locator("#message")).toHaveValue("Keep this draft");

  const machines = page.locator("#machines-tab"), machinePanel = page.locator("#machine-panel");
  await expect(machinePanel).toBeHidden();
  await machines.tap();
  await expect(machines).toHaveAttribute("aria-expanded", "true");
  await machines.tap();
  await expect(machinePanel).toBeHidden();
  await machines.tap();
  await machinePanel.locator(".machine-select").first().tap();
  await expect(machinePanel).toBeVisible();
  await expect(page.locator("#machine-detail")).toBeVisible();
  expect((await page.locator("#machine-detail").boundingBox()).x).toBe(before.x);
});

test("tablet pen swipes leave projects and sessions in place until a deliberate hold", async ({ page, request }) => {
  await page.setViewportSize({ width: 1194, height: 824 });
  await control(request, "reset", { manySessions: 60 });
  await login(page);
  const list = page.locator("#session-browser .registry-scroll");
  await list.evaluate(el => { el.scrollTop = 0; });
  const project = page.locator('.project-group[data-project="/workspace/services/payments-api"]');
  const session = project.locator(".session-card").nth(4);
  const order = () => list.locator("[data-project-key], [data-session-key]").evaluateAll(rows =>
    rows.map(row => row.dataset.projectKey ?? row.dataset.sessionKey));
  const before = await order();
  const pen = await page.context().newCDPSession(page);
  const send = (type, x, y) => pen.send("Input.dispatchMouseEvent", {
    type, pointerType: "pen", x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1,
  });
  for (const row of [project.locator(".project-open"), session]) {
    await expect(row).toBeInViewport({ ratio: 1 });
    const box = await row.boundingBox();
    const x = box.x + 40, y = box.y + box.height / 2;
    await send("mousePressed", x, y);
    await send("mouseMoved", x, y - 80);
    expect(await list.locator("[data-dragging]").count()).toBe(0);
    await send("mouseReleased", x, y - 80);
    expect(await order()).toEqual(before);
  }
  const box = await session.boundingBox();
  const x = box.x + 40, y = box.y + box.height / 2;
  await send("mousePressed", x, y);
  await expect(session.locator("..")).toHaveAttribute("data-dragging", "true");
  await send("mouseMoved", x, y - 60);
  await send("mouseReleased", x, y - 60);
  expect(await order()).not.toEqual(before);
  await pen.detach();
});

for (const width of [390, 320]) test(`sidebar touch-down and swipe do not highlight rows before selection at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await login(page);
  await page.locator("#conversation-nav-toggle").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("transform", "none");
  const settings = page.locator("#workspace-menu-toggle"), navBox = await settings.boundingBox();
  await page.mouse.move(navBox.x + navBox.width / 2, navBox.y + navBox.height / 2);
  expect(await settings.evaluate(element => element.matches(":hover"))).toBe(true);
  await expect(settings).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const navTouch = await page.context().newCDPSession(page);
  await navTouch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: navBox.x + 10, y: navBox.y + 15 }] });
  await expect(settings).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await navTouch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: navBox.x + 70, y: navBox.y + 15 }] });
  await navTouch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await navTouch.detach();
  await expect(settings).toHaveAttribute("aria-pressed", "false");
  const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  const payments = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  expect(await page.evaluate(() => matchMedia("(hover: none) and (pointer: coarse)").matches)).toBe(true);
  const box = await docs.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  expect(await docs.evaluate(element => element.matches(":hover"))).toBe(true);
  await expect(docs).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  await expect(docs).toHaveAttribute("aria-pressed", "false");
  await expect(docs).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 35 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 60 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
  await expect(docs).toHaveAttribute("aria-pressed", "false");
  await expect(payments).toHaveAttribute("aria-pressed", "true");
  await expect(docs).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await docs.tap();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await page.locator("#conversation-nav-toggle").tap();
  await expect(docs).toHaveAttribute("aria-pressed", "true");
  await expect(docs).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.screenshot({ path: info.outputPath("sidebar-selected.png"), animations: "disabled" });
});

for (const width of [1440, 390, 320]) test.describe(`connection status at ${width}px`, () => {
  test.use({ viewport: { width, height: 844 }, isMobile: width < 820, hasTouch: width < 820, colorScheme: width === 320 ? "dark" : "light" });
  test("healthy status is hidden, reconnecting is yellow, and recovery preserves the draft", async ({ page }, info) => {
    let transport, allow = true;
    const waiting = [];
    await page.routeWebSocket("**/bridge/browser", socket => {
      transport = socket;
      if (allow) socket.connectToServer();
      else waiting.push(socket);
    });
    await login(page);
    const status = page.locator("#connection-status");
    const visibleStatus = width < 820 ? page.locator(".conversation-heading .header-connection-dot") : status;
    await expect(status).toHaveClass(/connected/);
    await expect(visibleStatus).toBeHidden();
    await expect(page.locator("#refresh")).toHaveCount(0);
    await page.locator("#message").fill("Keep my reconnecting draft");
    const before = await page.locator("#conversation-view").boundingBox();
    const anchor = width < 820 ? page.locator("#session-actions-toggle") : page.locator("#workspace-menu-toggle");
    const anchorBefore = await anchor.boundingBox();
    await page.screenshot({ path: info.outputPath("healthy-navigation.png"), animations: "disabled" });
    allow = false;
    transport.close({ code: 1012, reason: "Synthetic restart" });
    await expect(status).toHaveClass("connection-dot reconnecting");
    await expect(visibleStatus).toBeVisible();
    await expect(visibleStatus.locator(".connection-light")).toHaveCSS("background-color", width === 320 ? "rgb(250, 204, 21)" : "rgb(202, 138, 4)");
    await expect(page.locator("#connection-notice")).toHaveCount(0);
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
    expect(await page.locator("#conversation-view").boundingBox()).toEqual(before);
    expect(await anchor.boundingBox()).toEqual(anchorBefore);
    await page.screenshot({ path: info.outputPath("reconnecting-navigation.png"), animations: "disabled" });
    await expect.poll(() => waiting.length).toBeGreaterThan(0);
    allow = true;
    for (const socket of waiting) socket.close({ code: 1012, reason: "Recovery allowed" });
    await expect(status).toHaveClass("connection-dot connected");
    await expect(visibleStatus).toBeHidden();
    await expect(page.locator("#message")).toHaveValue("Keep my reconnecting draft");
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
    expect(await anchor.boundingBox()).toEqual(anchorBefore);
  });
});

test("session actions stay below the header through touch down, dismissal and reopening", async ({ page }, info) => {
  await page.setViewportSize({ width: 402, height: 670 });
  await page.emulateMedia({ colorScheme: "dark" });
  await login(page);
  await page.locator("#app").evaluate(el => el.style.setProperty("--canvas-top", "62px"));
  const more = page.locator("#session-actions-toggle");
  const actions = page.getByRole("menu", { name: "Actions", exact: true });
  const button = await more.boundingBox(), header = await page.locator(".conversation-heading").boundingBox();
  await more.tap();
  await expect(actions).toBeVisible();
  const initial = await actions.boundingBox();
  expect(initial.x + initial.width).toBeCloseTo(button.x + button.width, 0);
  expect(initial.y).toBeCloseTo(header.y + header.height + 4, 0);
  expect(initial.y + initial.height).toBeLessThanOrEqual(670 - 8);
  await page.screenshot({ path: info.outputPath("header-actions.png"), animations: "disabled" });
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: button.x + 15, y: button.y + 12 }] });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await actions.boundingBox()).toEqual(initial);
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
  await expect(actions).toBeHidden();
  await more.tap();
  await expect(actions).toBeVisible();
  expect(await actions.boundingBox()).toEqual(initial);
  await actions.getByRole("menuitem", { name: "Copy workspace path" }).scrollIntoViewIfNeeded();
  await expect(actions.getByRole("menuitem", { name: "Copy workspace path" })).toBeInViewport();
});

for (const width of [390, 320]) test(`header actions toggle and keep drafts while the list has no extra session buttons at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await login(page);
  await page.locator("#message").fill("Keep the Payments draft");
  await page.locator("#conversation-nav-toggle").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  await expect(page.locator("#session-list").getByRole("button", { name: /^Session actions:/ })).toHaveCount(0);
  await docs.tap();
  const more = page.getByRole("button", { name: "Session actions", exact: true });
  await more.tap();
  await expect(page.getByRole("menuitem", { name: "Info", exact: true })).toBeVisible();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await more.tap();
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await more.tap();
  await expect(page.getByRole("menuitem", { name: "Info", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("touch-session-menu.png"), animations: "disabled" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).tap();
  await page.locator("#session-name").fill("Touch renamed");
  await page.locator("#annotation-dialog").getByRole("button", { name: "Save", exact: true }).tap();
  await expect(docs.locator(".card-title")).toHaveText("Touch renamed");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Touch renamed");
  await more.tap();
  await page.getByRole("menuitem", { name: "Info", exact: true }).tap();
  await expect(page.locator("#inspector-session-title")).toHaveText("Touch renamed");
  await page.locator("#inspector-close").tap();
  await expect(more).toBeFocused();
  await page.locator("#conversation-nav-toggle").tap();
  await expect(page.getByRole("button", { name: /^Project actions:/ })).toHaveCount(0);
  const project = page.locator('.project-group[data-project="/workspace/docs"] .project-toggle');
  await project.tap();
  await expect(project).toHaveAttribute("aria-expanded", "false");
  await project.tap();
  await expect(project).toHaveAttribute("aria-expanded", "true");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).tap();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(page.locator("#message")).toHaveValue("Keep the Payments draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("a message double tap opens copy actions while a single tap leaves them closed", async ({ page, request }, info) => {
  await login(page);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async value => { window.__touchCopy = value; },
  } }));
  const message = page.locator(".event.user").first();
  const text = await message.locator(".event-content").textContent();
  await expect(page.locator(".message-menu")).toHaveCount(0);
  await message.locator(".event-content").tap();
  await expect(page.getByRole("menu")).toBeHidden();
  await message.locator(".event-content").tap();
  await expect(page.getByRole("menuitem", { name: "Copy message", exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__touchCopy)).toBeUndefined();
  await page.screenshot({ path: info.outputPath("touch-message-menu.png"), animations: "disabled" });
  await page.getByRole("menuitem", { name: "Copy message", exact: true }).tap();
  await expect.poll(() => page.evaluate(() => window.__touchCopy)).toBe(text);
  await page.screenshot({ path: info.outputPath("touch-message-actions.png"), animations: "disabled" });
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("long pressing message text keeps native selection and never opens erga actions", async ({ page, request }) => {
  await login(page);
  const content = page.locator(".event.user .event-content").first();
  await content.scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    window.__nativeGestures = [];
    for (const type of ["pointerdown", "touchstart", "selectstart"]) {
      document.addEventListener(type, event => window.__nativeGestures.push({ type, prevented: event.defaultPrevented }));
    }
  });
  const point = await content.evaluate(element => {
    const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
    const range = document.createRange();
    range.setStart(node, 0); range.setEnd(node, Math.min(4, node.length));
    const rect = range.getBoundingClientRect();
    const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    if (!element.contains(document.elementFromPoint(point.x, point.y))) throw new Error("Long-press target is not visible message text");
    return point;
  });
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await page.waitForTimeout(900);
    await expect(page.getByRole("menu", { name: "Actions" })).toBeHidden();
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    // Desktop mobile emulation emits selectstart but does not provide OS long-press word selection.
    const gestures = await page.evaluate(() => window.__nativeGestures);
    expect(gestures).toEqual(expect.arrayContaining([
      { type: "pointerdown", prevented: false }, { type: "touchstart", prevented: false }, { type: "selectstart", prevented: false },
    ]));
    const selection = await content.evaluate(element => {
      const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode(), range = document.createRange();
      range.setStart(node, 0); range.setEnd(node, Math.min(4, node.length));
      getSelection().removeAllRanges(); getSelection().addRange(range);
      const selected = getSelection().toString();
      const allowed = element.dispatchEvent(new PointerEvent("contextmenu", {
        bubbles: true, cancelable: true, pointerType: "touch",
      }));
      return { selected, after: getSelection().toString(), allowed, userSelect: getComputedStyle(element).userSelect };
    });
    expect(selection.selected.length).toBeGreaterThan(0);
    expect(selection.after).toBe(selection.selected);
    expect(selection.allowed).toBe(true);
    expect(selection.userSelect).not.toBe("none");
    await expect(page.getByRole("menu", { name: "Actions" })).toBeHidden();
  } finally { await touch.detach(); }
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("message links and code-copy controls keep their own touch behavior", async ({ page }, info) => {
  await login(page);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async value => { window.__touchCopy = value; },
  } }));
  const link = page.locator(".markdown a").first();
  await link.evaluate(element => { element.setAttribute("href", "#fixture-link"); element.removeAttribute("target"); });
  await link.tap();
  await expect(page).toHaveURL(/#fixture-link$/);
  await expect(page.getByRole("menu")).toBeHidden();
  const copy = page.locator(".code-toolbar button").first();
  await expect(copy).toHaveAccessibleName("Copy code");
  await copy.tap();
  await expect(copy).toHaveText("Copied");
  await expect.poll(() => page.evaluate(() => window.__touchCopy)).toContain("retryBudget");
  await expect(page.getByRole("menu")).toBeHidden();
  await page.screenshot({ path: info.outputPath("code-copied-touch.png"), fullPage: true });
});

test("mobile drawer slides both ways without dimming the conversation and keeps inline search", async ({ page }, info) => {
  await login(page);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.evaluate(() => {
    window.__drawerMoved = false;
    window.__sampleDrawer = true;
    const panel = document.getElementById("session-panel");
    const sample = () => {
      const rect = panel.getBoundingClientRect();
      if (rect.left < -16 && rect.right > 16) window.__drawerMoved = true;
      if (window.__sampleDrawer) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.locator("#conversation-nav-toggle").tap();
  const drawer = page.locator("#session-panel");
  await expect(drawer).toHaveCSS("transform", "none");
  expect(await page.evaluate(() => window.__drawerMoved)).toBe(true);
  expect((await drawer.boundingBox()).width).toBeCloseTo(293, 0);
  await expect(drawer).toHaveCSS("box-shadow", "none");
  const backdrop = page.locator("#sidebar-backdrop");
  await expect(backdrop).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(backdrop).toHaveCSS("transition-duration", "0s");
  const field = await page.locator("#session-search").boundingBox(), toolbar = await drawer.locator("#sessions-group .sidebar-toolbar").boundingBox();
  const heading = await page.locator("#sessions-tab").boundingBox();
  expect(toolbar.y).toBe(heading.y);
  expect(toolbar.x).toBeGreaterThanOrEqual(heading.x + heading.width);
  expect(field.y + field.height / 2).toBeCloseTo(heading.y + heading.height / 2, 1);
  await expect(page.locator("#session-search")).toHaveCSS("border-width", "0px");
  expect(field.height).toBeCloseTo(heading.height, 1);
  expect(field.width).toBeCloseTo(36, 1);
  await page.screenshot({ path: info.outputPath("touch-drawer.png"), animations: "disabled" });
  const search = page.locator("#session-search");
  const listTop = (await page.locator("#session-list").boundingBox()).y;
  await searchSidebar(page);
  await search.fill("Payments");
  await expect(page.locator(".session-card")).toHaveCount(1);
  expect((await page.locator("#session-list").boundingBox()).y).toBe(listTop);
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await search.press("Escape");
  await expect(page.locator("#sessions-tab")).toBeFocused();
  await expect.poll(() => search.boundingBox()).toEqual(field);
  await page.evaluate(() => { window.__drawerMoved = false; });
  await page.locator("#session-pin").tap();
  await expect(page.locator("#session-panel")).toHaveAttribute("inert");
  await expect(page.locator("#workspace")).not.toHaveAttribute("inert");
  await expect(page.locator("#session-panel")).toBeHidden();
  expect(await page.evaluate(() => window.__drawerMoved)).toBe(true);
  await expect(backdrop).toBeHidden();
  await page.evaluate(() => { window.__sampleDrawer = false; });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("#conversation-nav-toggle").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("transition-duration", /0\.2s/);
});

test("edge drag tracks the finger, cancels and closes from a session without selecting it", async ({ page }, info) => {
  await login(page);
  await page.locator("#message").fill("Preserve this draft");
  await page.locator("#message").blur();
  const panel = page.locator("#session-panel"), rail = page.locator("#navigation-rail");
  await expect(panel).toBeHidden();
  const history = await page.locator(".history-panel").boundingBox();
  const touch = await page.context().newCDPSession(page);
  const send = (type, x, y = 340) => touch.send("Input.dispatchTouchEvent", {
    type, touchPoints: x === undefined ? [] : [{ x, y }],
  });
  await send("touchStart", 14);
  await send("touchMove", 110);
  const width = await panel.evaluate(el => el.offsetWidth);
  await expect.poll(async () => (await panel.boundingBox())?.x).toBeCloseTo(96 - width, 0);
  expect((await rail.boundingBox()).x).toBeCloseTo(96 - width, 0);
  await expect(page.locator("#sidebar-backdrop")).toBeHidden();
  await page.screenshot({ path: info.outputPath("partial-drawer.png") });
  await send("touchCancel");
  await expect(panel).toBeHidden();
  await send("touchStart", 14);
  await send("touchMove", 110);
  await expect(panel).toBeVisible();
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 110, y: 340 }, { x: 280, y: 380 }] });
  await expect(panel).toBeHidden();
  await send("touchEnd");
  await send("touchStart", 14);
  await send("touchMove", 125);
  await send("touchMove", 230);
  await send("touchEnd");
  await expect(panel).toHaveCSS("transform", "none");
  await expect(page.locator("#workspace-pages")).toHaveAttribute("inert");
  const docs = await page.locator(`.session-card[data-session-id="${DOCS}"]`).boundingBox();
  await send("touchStart", 250, docs.y + 16);
  await send("touchMove", 155, docs.y + 16);
  await expect.poll(async () => (await panel.boundingBox()).x).toBeCloseTo(-95, 0);
  await send("touchMove", 34, docs.y + 16);
  await send("touchEnd");
  await expect(panel).toBeHidden();
  await expect(rail).toBeHidden();
  await expect(page.locator("#workspace-pages")).not.toHaveAttribute("inert");
  await expect(page.locator("#conversation-nav-toggle")).toBeFocused();
  await expect(page.locator("#message")).toHaveValue("Preserve this draft");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  expect(await page.locator(".history-panel").boundingBox()).toEqual(history);
  await touch.detach();
});

test("grabbing a moving drawer keeps the first drag frame aligned with the finger", async ({ page }) => {
  await login(page);
  const panel = page.locator("#session-panel");
  await expect(panel).toBeHidden();
  const edge = await page.evaluate(() => {
    document.getElementById("conversation-nav-toggle").click();
    const panel = document.getElementById("session-panel");
    const rail = document.getElementById("navigation-rail");
    for (const element of [panel, rail]) {
      for (const animation of element.getAnimations()) {
        animation.pause();
        animation.currentTime = 50;
      }
    }
    window.firstDrag = new Promise(resolve => {
      const track = event => {
        if (event.pointerType !== "touch") return;
        window.removeEventListener("pointermove", track);
        resolve([panel, rail].map(el => el.getBoundingClientRect().right));
      };
      window.addEventListener("pointermove", track);
    });
    return panel.getBoundingClientRect().right;
  });
  expect(edge).toBeGreaterThan(80);
  expect(edge).toBeLessThan(300);
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: edge - 20, y: 430 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: edge - 65, y: 430 }] });
  const first = await page.evaluate(() => window.firstDrag);
  for (const right of first) expect(right).toBeCloseTo(edge - 45, 0);
  await touch.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
  await expect(panel).toHaveCSS("transform", "none");
  await touch.detach();
});

test("a short edge pull settles back but a flick opens the drawer even with reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await login(page);
  const touch = await page.context().newCDPSession(page);
  const panel = page.locator("#session-panel");
  const base = Date.now() / 1000 - .4;
  const pull = async (t, releaseMs) => {
    for (const [ms, x] of [[0, 12], [20, 46], [40, 90]]) {
      await touch.send("Input.dispatchTouchEvent", {
        type: ms ? "touchMove" : "touchStart", touchPoints: [{ x, y: 340 }], timestamp: t + ms / 1000,
      });
    }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: t + releaseMs / 1000 });
  };
  await pull(base, 200);
  await expect(panel).toBeHidden();
  await pull(base + .3, 50);
  await expect(panel).toHaveCSS("transform", "none");
  await expect(panel).not.toHaveCSS("transition-duration", "0s");
  await page.locator("#sidebar-backdrop").tap({ position: { x: 355, y: 340 } });
  await expect(panel).toBeHidden();
  await touch.detach();
});
