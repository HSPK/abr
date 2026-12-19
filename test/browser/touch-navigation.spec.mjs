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

test("landscape tablet sidebars slide in and out beside the rail unless motion is reduced", async ({ page }) => {
  await page.setViewportSize({ width: 1194, height: 834 });
  await login(page);
  for (const [tabId, pinId, selector] of [
    ["sessions-tab", "session-pin", "#session-panel"], ["machines-tab", "machine-pin", ".machine-sidebar-shell"],
  ]) {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const tab = page.locator(`#${tabId}`), panel = page.locator(selector);
    await tab.tap();
    await page.locator(`#${pinId}`).tap();
    await expect(panel).toBeHidden();
    for (const opening of [true, false]) {
      await panel.evaluate(el => {
        window.__slideFrames = [];
        const sample = () => {
          const style = getComputedStyle(el), x = new DOMMatrixReadOnly(style.transform === "none" ? undefined : style.transform).m41;
          if (style.visibility === "visible" && x < -el.offsetWidth * .1 && x > -el.offsetWidth * .9) {
            const tab = document.querySelector('#workspace-tabs [aria-selected="true"]').getBoundingClientRect();
            window.__slideFrames.push(document.elementFromPoint(tab.x + tab.width / 2, tab.y + tab.height / 2)?.closest('[role="tab"]')?.id);
          }
          if (el.getAnimations().length) requestAnimationFrame(sample);
        };
        el.addEventListener("transitionrun", () => requestAnimationFrame(sample), { once: true });
      });
      await tab.tap();
      if (opening) await expect(panel).toHaveCSS("transform", "none");
      else await expect(panel).toBeHidden();
      const frames = await page.evaluate(() => window.__slideFrames);
      expect(frames.length).toBeGreaterThan(0);
      expect([...new Set(frames)]).toEqual([tabId]);
    }
    await page.emulateMedia({ reducedMotion: "reduce" });
    await tab.tap();
    await expect(panel).toHaveCSS("transition-duration", "0s");
    await expect(panel).toHaveCSS("transform", "none");
    await tab.tap();
    await expect(panel).toBeHidden();
  }
});

test("landscape tablet rail taps toggle unpinned sidebars without resizing or repinning", async ({ page }) => {
  await page.setViewportSize({ width: 1194, height: 834 });
  await login(page);
  const sessions = page.locator("#sessions-tab"), panel = page.locator("#session-panel"), pin = page.locator("#session-pin");
  await page.locator("#message").fill("Keep this draft");
  await pin.tap();
  await expect(panel).toBeHidden();
  const history = page.locator(".history-panel"), before = await history.boundingBox();
  await sessions.tap();
  await expect(sessions).toHaveAttribute("aria-expanded", "true");
  await expect(pin).toHaveAccessibleName("Pin sessions");
  expect(await history.boundingBox()).toEqual(before);
  await sessions.tap();
  await expect(panel).toBeHidden();
  await sessions.tap();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).tap();
  await expect(panel).toBeHidden();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await sessions.tap();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).tap();
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  await sessions.tap();
  await pin.tap();
  await expect(pin).toHaveAccessibleName("Unpin sessions");

  const machines = page.locator("#machines-tab"), machinePanel = page.locator("#machine-panel");
  await machines.tap();
  await page.locator("#machine-pin").tap();
  await expect(machinePanel).toBeHidden();
  await machines.tap();
  await expect(machines).toHaveAttribute("aria-expanded", "true");
  await machines.tap();
  await expect(machinePanel).toBeHidden();
  await machines.tap();
  await machinePanel.locator(".machine-select").first().tap();
  await expect(machinePanel).toBeHidden();
  await machines.tap();
  await page.locator("#machine-pin").tap();
  await expect(page.locator("#machine-pin")).toHaveAccessibleName("Unpin machines");
});

for (const width of [390, 320]) test(`sidebar touch-down and swipe do not highlight rows before selection at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await login(page);
  await page.locator("#conversation-nav-toggle").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("transform", "none");
  const spaces = page.locator("#spaces-tab"), navBox = await spaces.boundingBox();
  await page.mouse.move(navBox.x + navBox.width / 2, navBox.y + navBox.height / 2);
  expect(await spaces.evaluate(element => element.matches(":hover"))).toBe(true);
  await expect(spaces).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const navTouch = await page.context().newCDPSession(page);
  await navTouch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: navBox.x + 10, y: navBox.y + 15 }] });
  await expect(spaces).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await navTouch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: navBox.x + 70, y: navBox.y + 15 }] });
  await navTouch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await navTouch.detach();
  await expect(spaces).toHaveAttribute("aria-selected", "false");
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

test("mobile drawer slides both ways with a fading backdrop and space around search", async ({ page }, info) => {
  await login(page);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.evaluate(() => {
    window.__drawerSamples = [];
    window.__sampleDrawer = true;
    const panel = document.getElementById("session-panel");
    const sample = () => {
      const rect = panel.getBoundingClientRect();
      window.__drawerSamples.push({
        partlyOnscreen: rect.left < -16 && rect.right > 16,
        backdrop: Number(getComputedStyle(document.getElementById("sidebar-backdrop")).opacity),
      });
      if (window.__sampleDrawer) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.locator("#conversation-nav-toggle").tap();
  const drawer = page.locator("#session-panel");
  await expect(drawer).toHaveCSS("transform", "none");
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.partlyOnscreen))).toBe(true);
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.backdrop > 0 && value.backdrop < 1))).toBe(true);
  const field = await page.locator("#session-search").boundingBox(), toolbar = await drawer.locator(".sidebar-toolbar").boundingBox();
  expect(toolbar.height).toBe(48);
  expect(Math.abs(field.y + field.height / 2 - toolbar.y - toolbar.height / 2)).toBeLessThan(1);
  const surface = await drawer.locator(".sidebar-toolbar .search-field").evaluate(el => getComputedStyle(el, "::before").height);
  expect(surface).toBe("36px");
  expect(field.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: info.outputPath("touch-drawer.png"), animations: "disabled" });
  await page.evaluate(() => { window.__drawerSamples = []; });
  await page.locator("#sessions-tab").tap();
  await expect(page.locator("#session-panel")).toHaveAttribute("inert");
  await expect(page.locator("#workspace")).not.toHaveAttribute("inert");
  await expect(page.locator("#session-panel")).toBeHidden();
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.partlyOnscreen))).toBe(true);
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.backdrop > 0 && value.backdrop < 1))).toBe(true);
  await page.evaluate(() => { window.__sampleDrawer = false; });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("#conversation-nav-toggle").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("transition-duration", "0s");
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
  await expect.poll(async () => (await panel.boundingBox())?.x).toBeCloseTo(-224, 0);
  expect((await rail.boundingBox()).x).toBeCloseTo(-224, 0);
  await expect(page.locator("#sidebar-backdrop")).toHaveCSS("opacity", "0.3");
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
    for (const element of [panel, rail, document.getElementById("sidebar-backdrop")]) {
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
  await expect(panel).toHaveCSS("transition-duration", "0s");
  await page.locator("#sidebar-backdrop").tap({ position: { x: 355, y: 340 } });
  await expect(panel).toBeHidden();
  await touch.detach();
});
