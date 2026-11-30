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

for (const width of [390, 320]) test(`sidebar touch-down and swipe do not highlight rows before selection at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await login(page);
  const boards = page.locator("#boards-tab"), navBox = await boards.boundingBox();
  await page.mouse.move(navBox.x + navBox.width / 2, navBox.y + navBox.height / 2);
  expect(await boards.evaluate(element => element.matches(":hover"))).toBe(true);
  await expect(boards).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const navTouch = await page.context().newCDPSession(page);
  await navTouch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: navBox.x + 10, y: navBox.y + 15 }] });
  await expect(boards).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await navTouch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: navBox.x + 70, y: navBox.y + 15 }] });
  await navTouch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await navTouch.detach();
  await expect(boards).toHaveAttribute("aria-selected", "false");
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.locator("#sessions-tab").tap();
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
  await page.screenshot({ path: info.outputPath("sidebar-touch-contact.png"), animations: "disabled" });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 35 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 60 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
  await expect(docs).toHaveAttribute("aria-pressed", "false");
  await expect(payments).toHaveAttribute("aria-pressed", "true");
  await expect(docs).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await docs.tap();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await page.locator("#sessions-tab").tap();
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
    await expect(status).toHaveClass(/connected/);
    await expect(status).toBeHidden();
    await expect(page.locator("#refresh")).toHaveCount(0);
    await page.locator("#message").fill("Keep my reconnecting draft");
    const before = await page.locator("#conversation-view").boundingBox();
    const settings = await page.locator("#workspace-menu-toggle").boundingBox();
    await page.screenshot({ path: info.outputPath("healthy-navigation.png"), animations: "disabled" });
    allow = false;
    transport.close({ code: 1012, reason: "Synthetic restart" });
    await expect(status).toHaveClass("connection-dot reconnecting");
    await expect(status).toBeVisible();
    await expect(status.locator(".connection-light")).toHaveCSS("background-color", width === 320 ? "rgb(250, 204, 21)" : "rgb(202, 138, 4)");
    await expect(page.locator("#connection-notice")).toHaveCount(0);
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
    expect(await page.locator("#conversation-view").boundingBox()).toEqual(before);
    expect(await page.locator("#workspace-menu-toggle").boundingBox()).toEqual(settings);
    await page.screenshot({ path: info.outputPath("reconnecting-navigation.png"), animations: "disabled" });
    await expect.poll(() => waiting.length).toBeGreaterThan(0);
    allow = true;
    for (const socket of waiting) socket.close({ code: 1012, reason: "Recovery allowed" });
    await expect(status).toHaveClass("connection-dot connected");
    await expect(status).toBeHidden();
    await expect(page.locator("#message")).toHaveValue("Keep my reconnecting draft");
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
    expect(await page.locator("#workspace-menu-toggle").boundingBox()).toEqual(settings);
  });
});

for (const width of [390, 320]) test(`header actions toggle and keep drafts while the list has no extra session buttons at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await login(page);
  await page.locator("#message").fill("Keep the Payments draft");
  await page.locator("#sessions-tab").tap();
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
  await page.locator("#sessions-tab").tap();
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

test("long pressing message text keeps native selection and never opens abr actions", async ({ page, request }) => {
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

test("message links and code-copy controls keep their own touch behavior", async ({ page }) => {
  await login(page);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async value => { window.__touchCopy = value; },
  } }));
  const link = page.locator(".markdown a").first();
  await link.evaluate(element => { element.setAttribute("href", "#fixture-link"); element.removeAttribute("target"); });
  await link.tap();
  await expect(page).toHaveURL(/#fixture-link$/);
  await expect(page.getByRole("menu")).toBeHidden();
  await page.locator(".code-block").first().getByRole("button", { name: "Copy code", exact: true }).tap();
  await expect.poll(() => page.evaluate(() => window.__touchCopy)).toContain("retryBudget");
  await expect(page.getByRole("menu")).toBeHidden();
});

test("mobile drawer and backdrop fade both ways and closing restores interaction immediately", async ({ page }, info) => {
  await login(page);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.evaluate(() => {
    window.__drawerSamples = [];
    window.__sampleDrawer = true;
    const sample = () => {
      window.__drawerSamples.push({
        panel: Number(getComputedStyle(document.getElementById("session-panel")).opacity),
        backdrop: Number(getComputedStyle(document.getElementById("app"), "::after").opacity),
      });
      if (window.__sampleDrawer) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.locator("#sessions-tab").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.panel > 0 && value.panel < 1))).toBe(true);
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.backdrop > 0 && value.backdrop < 1))).toBe(true);
  await page.screenshot({ path: info.outputPath("touch-drawer.png"), animations: "disabled" });
  await page.evaluate(() => { window.__drawerSamples = []; });
  await page.getByRole("button", { name: "Close sessions", exact: true }).tap();
  await expect(page.locator("#session-panel")).toHaveAttribute("inert");
  await expect(page.locator("#workspace")).not.toHaveAttribute("inert");
  await expect(page.locator("#session-panel")).toBeHidden();
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.panel > 0 && value.panel < 1))).toBe(true);
  await page.evaluate(() => { window.__sampleDrawer = false; });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("#sessions-tab").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("transition-duration", "0s");
});
