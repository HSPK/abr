import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, MACHINE, PAYMENTS, expandSessionProjects } from "./fixtures.mjs";
import { openMachine } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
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

for (const width of [1440, 844, 390, 320]) {
  test.describe(`responsive interactions ${width}`, () => {
    const compact = width < 820 || width === 844;
    test.use({ viewport: { width, height: width === 844 ? 390 : 1000 }, hasTouch: compact, isMobile: compact });
    test("anchored tips, queue hover and resizing preserve the composer and draft", async ({ page, request }, info) => {
      if (width === 390) await page.emulateMedia({ colorScheme: "dark" });
      await control(request, "session", { id: PAYMENTS, patch: {
        models: [{ id: "gpt-fixture", name: "Fixture model", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] }, { id: "other", name: "Other model" }],
        usage: { context: { currentTokens: 32000, tokenLimit: 128000, reportedAt: new Date().toISOString() },
          lastCall: { inputTokens: 1200, outputTokens: 240, cacheReadTokens: 800, reportedAt: new Date().toISOString() } },
      } });
      await login(page);
      if (compact) {
        await expect(page.locator("#navigation-rail")).toBeHidden();
        const workspace = await page.locator("#workspace").boundingBox();
        expect(workspace.width).toBe(width);
        expect(workspace.y).toBe(0);
        await expect(page.locator("#conversation-nav-toggle")).toBeVisible();
        await expect(page.locator("#workspace-tabs")).toBeHidden();
      }
      const queue = page.getByRole("button", { name: "Queue next prompt", exact: true });
      await expect(queue).toHaveAttribute("aria-pressed", "false");
      const queueBox = await queue.boundingBox();
      await queue.hover();
      expect(await queue.boundingBox()).toEqual(queueBox);
      await queue.click();
      await expect(queue).toHaveAttribute("aria-pressed", "true");
      await expect(queue).toHaveCSS("text-decoration-line", "none");
      expect(await queue.boundingBox()).toEqual(queueBox);
      await expect(page.locator("#interrupt")).toHaveCSS("border-radius", "50%");
      expect((await page.locator("#interrupt").boundingBox()).height).toBe(compact ? 44 : 34);
      const before = await page.locator("#message-form").boundingBox();
      await page.locator("#model-settings").click();
      await expect(page.locator(".composer-popover")).toBeVisible();
      await expect(page.locator(".composer-popover")).toHaveCSS("opacity", "1");
      const apply = page.getByRole("button", { name: "Use model", exact: true });
      await expect(apply).toBeInViewport({ ratio: 1 });
      await expect(apply).toBeDisabled();
      await expect(apply).toHaveCSS("border-radius", "999px");
      const other = page.getByRole("button", { name: "Other model", exact: true });
      if (compact) await other.tap();
      else await other.click();
      await expect(apply).toBeEnabled();
      await expect(apply).toHaveCSS("border-radius", "999px");
      await expect(other).toHaveCSS("border-radius", "5px");
      if (!compact) {
        await apply.hover();
        await expect(apply).toHaveCSS("border-radius", "999px");
        await page.mouse.move(0, 0);
      }
      await expect(page.locator(".modal, .dialog-backdrop")).toHaveCount(0);
      expect(await page.locator("#message-form").boundingBox()).toEqual(before);
      const tip = await page.locator(".composer-popover").boundingBox();
      const trigger = await page.locator("#model-settings").boundingBox();
      expect(tip.y).toBeGreaterThanOrEqual(0);
      await expect(page.getByRole("searchbox", { name: "Search models" })).toBeInViewport({ ratio: 1 });
      expect(tip.y + tip.height).toBeLessThanOrEqual(trigger.y);
      expect(trigger.y - tip.y - tip.height).toBeLessThanOrEqual(32);
      await page.screenshot({ path: info.outputPath("model-tip.png"), animations: "disabled" });
      await page.locator("#message").click();
      await expect(page.locator(".composer-popover")).toHaveCount(0);
      await expect(page.locator("#message")).toBeFocused();
      await page.locator("#model-settings").click();
      await page.locator("#usage-toggle").click();
      await expect(page.locator(".composer-popover")).toBeVisible();
      expect(await page.locator("#message-form").boundingBox()).toEqual(before);
      await page.screenshot({ path: info.outputPath("context-tip.png"), animations: "disabled" });
      await page.keyboard.press("Escape");
      await expect(page.locator(".composer-popover")).toHaveCount(0);

      await page.locator("#message").fill("Keep this exact draft.");
      const input = page.locator("#message");
      const grip = page.getByRole("separator", { name: "Resize message input" });
      const initial = (await input.boundingBox()).height;
      const enlarged = Math.min(initial + 120, Number(await grip.getAttribute("aria-valuemax")));
      const handle = await grip.boundingBox();
      await page.mouse.move(handle.x + handle.width / 2, handle.y + 6);
      await page.mouse.down();
      await page.mouse.move(handle.x + handle.width / 2, handle.y - 114, { steps: 6 });
      await page.mouse.up();
      await expect.poll(async () => (await input.boundingBox()).height).toBe(enlarged);
      await input.fill("Keep this exact draft.\nAnd this second line.");
      expect((await input.boundingBox()).height).toBe(enlarged);
      const cancelHandle = await grip.boundingBox();
      await page.mouse.move(cancelHandle.x + cancelHandle.width / 2, cancelHandle.y + 6);
      await page.mouse.down();
      await page.mouse.move(cancelHandle.x + cancelHandle.width / 2, cancelHandle.y + 36, { steps: 3 });
      await expect.poll(async () => (await input.boundingBox()).height).toBe(enlarged - 30);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect.poll(async () => (await input.boundingBox()).height).toBe(enlarged);
      await grip.hover();
      const gutter = await grip.evaluate(element => {
        const composer = element.parentElement;
        const above = [...composer.parentElement.children].filter(item => item !== composer && item.getClientRects().length).at(-1);
        const form = composer.getBoundingClientRect(), panel = above.getBoundingClientRect(), box = element.getBoundingClientRect();
        const line = getComputedStyle(element, "::before");
        return { center: box.top + box.height / 2, expected: (panel.bottom + form.top) / 2,
          lineTop: box.top + parseFloat(line.top), lineBottom: box.top + parseFloat(line.top) + parseFloat(line.height),
          panelBottom: panel.bottom, formTop: form.top };
      });
      expect(Math.abs(gutter.center - gutter.expected)).toBeLessThanOrEqual(1);
      expect(gutter.formTop).toBeCloseTo(gutter.panelBottom, 0);
      expect((gutter.lineTop + gutter.lineBottom) / 2).toBeCloseTo(gutter.formTop, 0);
      expect(await grip.evaluate(element => {
        const form = element.parentElement.getBoundingClientRect(), box = element.getBoundingClientRect();
        const line = getComputedStyle(element, "::before"), radius = parseFloat(getComputedStyle(element.parentElement).borderRadius);
        return parseFloat(line.width) === 24 && box.left + parseFloat(line.left) >= form.left + radius &&
          box.left + parseFloat(line.left) + parseFloat(line.width) <= form.right - radius;
      })).toBe(true);
      await page.screenshot({ path: info.outputPath("resized-input-hover.png"), animations: "disabled" });
      await grip.press("Enter");
      await expect(input).toHaveValue("Keep this exact draft.\nAnd this second line.");
      expect((await input.boundingBox()).height).toBeLessThan(initial + 120);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.setViewportSize({ width, height: 420 });
      await grip.press("End");
      expect((await input.boundingBox()).height).toBeLessThanOrEqual(Number(await grip.getAttribute("aria-valuemax")));
      await expect(page.locator("#interrupt")).toBeInViewport({ ratio: 1 });
    });
  });
}

test("the running mark follows only the live tail and real session activity", async ({ page, request }, info) => {
  await login(page);
  const row = page.locator(".running-row");
  await expect(row).toHaveCount(1);
  await expect(row.locator(".running-mark")).toHaveCount(1);
  await expect(row.locator(".running-elapsed")).toHaveText(/^(?:\d+h \d+m )?(?:\d+m )?\d+s$/);
  await expect(page.locator('article[data-speaker="copilot"] > .running-row')).toBeVisible();
  const initialStartedAt = await row.getAttribute("data-started-at");
  expect(await row.evaluate(element => element.getAnimations().some(animation => animation.playState === "running"))).toBe(true);
  await control(request, "events", { type: "tool.execution_start", data: { toolCallId: "live-pulse", toolName: "bash" } });
  await expect(page.locator('[data-tool-call-id="live-pulse"] .running-mark')).toHaveCount(0);
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute("data-started-at", initialStartedAt);
  await expect(page.locator('article[data-speaker="copilot"] > .running-row')).toBeVisible();
  await page.screenshot({ path: info.outputPath("running-tool.png") });
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#theme-toggle").click();
  await page.keyboard.press("Escape");
  await page.screenshot({ path: info.outputPath("running-tool-dark.png") });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(row).toHaveCSS("animation-name", "none");
  await control(request, "session", { id: PAYMENTS, patch: { connected: false, activity: "unknown" } });
  await expect(row).toContainText("Reconnecting");
  await expect(row).toHaveAttribute("data-started-at", initialStartedAt);
  await control(request, "session", { id: PAYMENTS, patch: { connected: true, activity: "running" } });
  await expect(row).not.toContainText("Reconnecting");
  await expect(row).toHaveAttribute("data-started-at", initialStartedAt);
  for (const patch of [{ activity: "idle" }, { activity: "waiting_permission" }, { activity: "running", connected: false }]) {
    await control(request, "session", { id: PAYMENTS, patch });
    await expect(page.locator(".running-row")).toHaveCount(0);
    await expect(page.locator(".running-mark")).toHaveCount(0);
  }
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running", connected: true } });
  await expect(row).toBeVisible();
  const startedAt = await row.getAttribute("data-started-at");
  await openMachine(page, MACHINE);
  await expect(row).toBeHidden();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute("data-started-at", startedAt);
});

test("sidebar resize hover stays inside the panel corner curves", async ({ page }, info) => {
  await login(page);
  const grip = page.locator("#sidebar-resize");
  await grip.hover();
  expect(await grip.evaluate(element => {
    const line = getComputedStyle(element, "::after");
    const radius = parseFloat(getComputedStyle(element.parentElement).borderRadius);
    return parseFloat(line.height) === 24 && parseFloat(line.top) >= radius &&
      parseFloat(line.top) + parseFloat(line.height) <= element.getBoundingClientRect().height - radius;
  })).toBe(true);
  await page.screenshot({ path: info.outputPath("sidebar-resize-hover.png"), animations: "disabled" });
});

test("automatic input height stops at five lines without disturbing the live input", async ({ page }) => {
  await login(page);
  const input = page.locator("#message");
  await input.fill("1\n2\n3\n4\n5");
  await expect.poll(() => input.evaluate(element => {
    const style = getComputedStyle(element);
    return Math.abs(element.clientHeight - (5 * parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)));
  })).toBeLessThanOrEqual(1);
  const five = (await input.boundingBox()).height;
  await input.fill("1\n2\n3\n4\n5\n6\n7");
  await expect(input).toHaveCSS("overflow-y", "auto");
  expect(Math.abs((await input.boundingBox()).height - five)).toBeLessThanOrEqual(1);
  await input.fill("1");
  await expect.poll(async () => (await input.boundingBox()).height).toBeLessThan(five);
});
