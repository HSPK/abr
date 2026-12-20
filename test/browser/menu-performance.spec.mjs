import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, expandSessionProjects } from "./fixtures.mjs";

for (const kind of ["desktop-session", "touch-session", "touch-message"]) test.describe(kind, () => {
  const touch = kind.startsWith("touch");
  test.use({ viewport: { width: touch ? 390 : 1440, height: 900 }, isMobile: touch, hasTouch: touch });

  test("menu is fully visible on its first positioned frame and dismisses without an animation delay", async ({ page, request }, info) => {
    expect((await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } })).ok()).toBe(true);
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await page.evaluate(() => {
      document.addEventListener("contextmenu", () => {
        const start = performance.now();
        let handlerMs, firstFrame;
        queueMicrotask(() => { handlerMs = performance.now() - start; });
        window.__menuPaint = new Promise((resolve, reject) => {
          const sample = () => {
            const menu = document.querySelector('.context-menu[data-expanded]');
            if (menu) {
              const style = getComputedStyle(menu), bounds = menu.getBoundingClientRect();
              if (style.visibility === "visible" && bounds.width && bounds.x >= 0 && bounds.right <= innerWidth &&
                  bounds.y >= 0 && bounds.bottom <= innerHeight) {
                firstFrame ??= { opacity: Number(style.opacity), elapsedMs: performance.now() - start };
                if (Number(style.opacity) >= 0.999) {
                  resolve({ handlerMs, firstFrame, opaqueMs: performance.now() - start }); return;
                }
              }
            }
            if (performance.now() - start > 2000) { reject(new Error("Menu did not paint")); return; }
            requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });
      }, { capture: true, once: true });
    });
    if (kind === "touch-message") {
      const message = page.locator(".event.user .event-content").first();
      await message.tap(); await message.tap();
    } else {
      const trigger = page.getByRole("button", { name: "Session actions", exact: true });
      if (touch) await trigger.tap();
      else await trigger.click();
    }
    const paint = await page.evaluate(() => window.__menuPaint);
    await info.attach("menu-paint", { body: JSON.stringify({ kind, ...paint }), contentType: "application/json" });
    console.log(`Menu paint ${kind}: ${JSON.stringify(paint)}`);
    expect(paint.firstFrame.opacity).toBe(1);
    expect(paint.handlerMs).toBeLessThan(50);
    expect(paint.opaqueMs).toBeLessThan(100);
    await expect(page.getByRole("menuitem", { name: kind === "touch-message" ? "Copy message" : "Info", exact: true })).toBeVisible();
    const remaining = await page.evaluate(async () => {
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise(resolve => requestAnimationFrame(resolve));
      return document.querySelectorAll(".context-menu").length;
    });
    expect(remaining).toBe(0);
    await expect(page.locator("#events")).toContainText("Retry strategy");
  });
});

for (const hasTouch of [false, true]) test.describe(`menu pointer ${hasTouch ? "coarse" : "fine"}`, () => {
test.use({ hasTouch });
test("context menus retarget in place and fast sweeps have one stable highlight without refocusing stationary items", async ({ page, request }) => {
  await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  const cards = page.locator(".session-card");
  await cards.last().click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Actions", exact: true });
  await expect(menu).toBeVisible();
  await menu.evaluate(element => { window.__firstMenu = element; });
  await cards.nth(1).click({ button: "right" });
  await expect(menu).toBeVisible();
  expect(await menu.evaluate(element => element === window.__firstMenu)).toBe(true);
  await expect.poll(() => menu.evaluate(element => element.contains(document.activeElement))).toBe(true);
  await page.evaluate(() => {
    window.__focusCalls = [];
    const focus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (...args) {
      if (this.closest(".context-menu")) window.__focusCalls.push(this.getAttribute("role"));
      return focus.apply(this, args);
    };
  });
  for (const name of ["Open session", "Files", "Info", "Files", "Open session"]) {
    const item = menu.getByRole("menuitem", { name, exact: true });
    await item.hover();
    const feedback = await item.evaluate(element => ({
      highlighted: element.hasAttribute("data-highlighted"),
      count: element.parentElement.querySelectorAll("[data-highlighted]").length,
      background: getComputedStyle(element).backgroundColor,
      animations: element.getAnimations().length,
    }));
    expect(feedback.highlighted).toBe(true);
    expect(feedback.count).toBe(1);
    expect(feedback.background).not.toBe("rgba(0, 0, 0, 0)");
    expect(feedback.animations).toBe(0);
    const repeated = await item.evaluate(element => {
      const before = window.__focusCalls.length;
      for (let index = 0; index < 20; index++) element.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      return window.__focusCalls.length - before;
    });
    expect(repeated).toBe(0);
  }
  expect(await page.evaluate(() => window.__focusCalls.filter(role => role === "menu").length)).toBe(0);
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Files", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(menu.getByRole("menuitem", { name: "Files", exact: true })).toBeFocused();
  await page.evaluate(() => {
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const target = document.querySelector(".project-toggle");
    const bounds = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: bounds.left + 12, clientY: bounds.top + 12 }));
  });
  await expect(menu.getByRole("menuitem", { name: "Set project alias", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Open session", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  for (const card of await cards.all()) {
    await card.hover();
    expect(await card.evaluate(element => element.getAnimations().every(animation =>
      animation instanceof CSSTransition && ["color", "background-color"].includes(animation.transitionProperty)))).toBe(true);
    await page.locator("#sessions-tab").hover();
    expect(await card.evaluate(element => getComputedStyle(element).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  }
});
});

test("opening a code menu does not extract the code until Copy code is chosen", async ({ page, context, request }) => {
  await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const code = page.locator(".code-block pre").first();
  await expect(code).toBeVisible();
  const expected = await code.evaluate(element => {
    const read = Object.getOwnPropertyDescriptor(Node.prototype, "textContent").get;
    const text = read.call(element);
    window.__codeReads = 0;
    Object.defineProperty(element, "textContent", { configurable: true, get() { window.__codeReads++; return read.call(this); } });
    return text;
  });
  await code.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy code", exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__codeReads)).toBe(0);
  await page.getByRole("menuitem", { name: "Copy code", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  expect(await page.evaluate(() => window.__codeReads)).toBe(1);
});
