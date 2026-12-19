import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

for (const width of [1440, 390, 320]) {
  test.describe(`conversation end spacing at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width <= 820, hasTouch: width <= 820 });
    for (const tail of ["tools", "text"]) {
      test(`${tail} tail keeps its inset through composer growth and detail clicks`, async ({ page, request }, info) => {
        const reset = await request.post(`${CONTROL_URL}/reset`, {
          headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { denseTools: 320, toolTail: tail === "tools" },
        });
        expect(reset.ok()).toBe(true);
        await request.post(`${CONTROL_URL}/session`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
          data: { id: PAYMENTS, patch: { activity: "idle" } } });
        await page.goto("/");
        await page.locator("#token").fill(TEST_TOKEN);
        await page.locator("#connect").click();
        await expandSessionProjects(page);
        await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
        const viewport = page.locator("#events");
        await expect(viewport).toHaveAttribute("data-total-items", /[1-9]/);
        await viewport.locator(".tool-toggle").click();
        await viewport.press("End");
        const geometry = () => viewport.evaluate(element => {
          const last = [...element.querySelectorAll(".tool-badge, .event .markdown, .event .event-content")].at(-1);
          const rows = [...new Map([...element.querySelectorAll(".tool-badge")].map(badge => {
            const r = badge.getBoundingClientRect();
            return [Math.round(r.top), { top: r.top, bottom: r.bottom }];
          })).values()].sort((a, b) => a.top - b.top);
          return {
            endGap: element.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom,
            scrollBottom: -element.scrollTop,
            rowGaps: rows.slice(1).map((row, index) => row.top - rows[index].bottom),
            viewportPadding: getComputedStyle(element).padding,
          };
        });
        const expectedGap = (width <= 820 ? 12 : 24) + (tail === "tools" ? 4 : 8);
        await expect.poll(async () => Math.abs((await geometry()).endGap - expectedGap)).toBeLessThan(1);
        for (const gap of (await geometry()).rowGaps) expect(Math.abs(gap - 2)).toBeLessThan(1);
        await page.locator("#message").fill("Keep this draft.\nSecond line.\nThird line.");
        await expect.poll(async () => Math.abs((await geometry()).endGap - expectedGap)).toBeLessThan(1);
        await page.locator("#events .tool-badge").last().click();
        await expect(page.locator("#tool-dialog")).toBeVisible();
        await page.locator("#tool-dialog-close").click();
        await expect.poll(async () => Math.abs((await geometry()).endGap - expectedGap)).toBeLessThan(1);
        expect((await geometry()).scrollBottom).toBeLessThanOrEqual(1);
        expect((await geometry()).viewportPadding).toBe("0px");
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await expect(page.locator("#message")).toHaveValue("Keep this draft.\nSecond line.\nThird line.");
        await page.screenshot({ path: info.outputPath(`${tail}-tail.png`), fullPage: true });
      });
    }
  });
}
