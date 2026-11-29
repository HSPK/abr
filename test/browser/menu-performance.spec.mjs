import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

for (const kind of ["desktop-session", "touch-session", "touch-message"]) test.describe(kind, () => {
  const touch = kind.startsWith("touch");
  test.use({ viewport: { width: touch ? 390 : 1440, height: 900 }, isMobile: touch, hasTouch: touch });

  test("menu is fully visible on its first positioned frame and dismisses without an animation delay", async ({ page, request }, info) => {
    expect((await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } })).ok()).toBe(true);
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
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
