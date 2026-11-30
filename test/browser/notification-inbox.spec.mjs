import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, setCompletionWatch } from "./fixtures.mjs";
import { expectDividerCentered } from "./panels.mjs";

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
async function checkOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.locator("#notifications-page").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
}
test.beforeEach(async ({ request, context }) => {
  await control(request, "reset");
  await context.addInitScript(() => Object.defineProperty(Notification, "permission", { get: () => "denied" }));
});

for (const [name, viewport, colorScheme, hasTouch] of [
  ["wide-light", { width: 2000, height: 1000 }, "light", false],
  ["desktop-dark", { width: 1440, height: 900 }, "dark", false],
  ["mobile-light", { width: 390, height: 844 }, "light", true],
  ["narrow-dark", { width: 320, height: 640 }, "dark", true],
]) test.describe(name, () => {
  test.use({ viewport, colorScheme, hasTouch });
  test("notifications use list and detail panels and retain opening, read and dismiss behavior", async ({ page, request }, info) => {
    await control(request, "session", { id: DOCS, patch: { activity: "waiting_input", title: "Review the training comparison report" } });
    await login(page);
    await page.locator("#message").fill("Keep the Payments draft.");
    await setCompletionWatch(page, true);
    await page.locator("#notifications-tab").click();
    await expect(page.locator(".notification-row")).toHaveCount(1);
    await expect(page.locator(".notifications-summary")).toHaveText("1 pending");
    await expect(page.locator(".notifications-summary")).not.toContainText("0 unread");
    const item = page.locator(`.notification-item[data-session-id="${DOCS}"]`);
    await expect(item.locator(".session-indicator")).toHaveAttribute("data-state", "attention");
    await expect(item.locator(".notification-title")).toHaveCSS("font-weight", "400");
    await expect(item).toHaveCSS("border-radius", "8px");
    await page.evaluate(() => document.fonts.ready);
    const inbox = await page.locator(".notifications-inbox").boundingBox();
    const list = await page.locator(".notification-list").boundingBox();
    const panel = await page.locator("#notifications-page").boundingBox();
    expect(Math.abs(inbox.x - panel.x)).toBeLessThan(1);
    expect(list.x).toBeGreaterThanOrEqual(inbox.x);
    expect(list.x + list.width).toBeLessThanOrEqual(inbox.x + inbox.width);
    const detail = page.getByRole("region", { name: "Notification details", exact: true });
    const resize = page.getByRole("separator", { name: "Resize notification list", exact: true });
    await expect(page.locator("#notification-detail")).toHaveText("Select a notification to open its session.");
    if (viewport.width >= 1440) {
      expect(inbox.width).toBe(268);
      await expect(detail).toBeVisible();
      await expectDividerCentered(resize, page.locator("#notification-list-panel"), detail);
    } else {
      expect(Math.abs(inbox.width - panel.width)).toBeLessThan(1);
      await expect(detail).toBeHidden();
      await expect(resize).toBeHidden();
    }
    await checkOverflow(page);
    await page.screenshot({ path: info.outputPath("one-pending.png"), animations: "disabled" });
    const title = await item.locator(".notification-title").boundingBox();
    await item.focus();
    await expect(item.locator(".notification-title")).toHaveCSS("font-weight", "400");
    expect(await item.locator(".notification-title").boundingBox()).toEqual(title);
    await item.press("Enter");
    await expect(page.locator(".conversation-heading h1")).toHaveText("Review the training comparison report");
    await page.locator("#message").fill("Keep the Docs draft.");

    await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
    await page.locator("#notifications-tab").click();
    await expect(page.locator(".notification-completed")).toHaveCount(1);
    await expect(page.locator(".notifications-summary")).toHaveText("1 pending · 1 unread");
    await expect(page.locator(".notification-completed")).toHaveAttribute("data-read", "false");
    await expect(page.locator(".notification-completed .notification-status")).toHaveText("Unread");
    await checkOverflow(page);
    await page.screenshot({ path: info.outputPath("pending-and-completed.png"), animations: "disabled" });
    await page.locator(`.notification-completed .notification-item[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
    await expect(page.locator("#message")).toHaveValue("Keep the Payments draft.");
    await page.locator("#notifications-tab").click();
    const completed = page.locator(".notification-completed");
    await expect(completed).toHaveAttribute("data-read", "true");
    await expect(completed).toHaveCSS("opacity", "1");
    await expect(completed.locator(".notification-status")).toHaveText("Read");
    await expect(completed.locator(".session-indicator")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(completed.locator(".session-indicator")).toHaveCSS("opacity", "1");
    await expect(completed.locator(".notification-title")).toHaveCSS("font-weight", "400");
    const dismiss = completed.getByRole("button", { name: "Dismiss notification for Payments API" });
    await dismiss.focus();
    await expect(dismiss).toHaveCSS("opacity", "1");
    await dismiss.press("Enter");
    await expect(completed).toHaveCount(0);
    await expect(page.locator("#notifications-page")).toBeVisible();
    await expect(page.locator(".notification-row")).toHaveCount(1);

    await control(request, "session", { id: DOCS, patch: { activity: "idle" } });
    await expect(page.locator(".notification-row")).toHaveCount(0);
    await expect(page.locator(".notifications-empty")).toContainText("You're all caught up");
    await expect(page.locator(".notifications-summary")).toHaveText("No new notifications");
    await checkOverflow(page);
    await page.screenshot({ path: info.outputPath("empty-inbox.png"), animations: "disabled" });
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
});

test("notification list resizing stays centered and preserves drafts and list actions", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await control(request, "session", { id: DOCS, patch: { activity: "waiting_permission" } });
  await login(page);
  await page.locator("#message").fill("Preserve the draft while resizing notifications.");
  await page.locator("#notifications-tab").click();
  const list = page.locator("#notification-list-panel"), detail = page.locator("#notification-detail");
  const handle = page.getByRole("separator", { name: "Resize notification list", exact: true });
  await handle.focus();
  await handle.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "278");
  await expectDividerCentered(handle, list, detail);
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2);
  await expect(handle).toHaveAttribute("aria-valuenow", "338");
  await expectDividerCentered(handle, list, detail);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(handle).toHaveAttribute("aria-valuenow", "278");
  await handle.press("Home");
  await expect(handle).toHaveAttribute("aria-valuenow", "220");
  await expectDividerCentered(handle, list, detail);
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#message")).toHaveValue("Preserve the draft while resizing notifications.");
  await page.locator("#notifications-tab").click();
  await expect(handle).toHaveAttribute("aria-valuenow", "220");
  await handle.dblclick();
  await expect(handle).toHaveAttribute("aria-valuenow", "268");
  await expectDividerCentered(handle, list, detail);
  await expect(detail).toHaveText("Select a notification to open its session.");
  await expect(page.locator(`.notification-item[data-session-id="${DOCS}"]`)).toBeVisible();
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("long attention and completion lists share one scroll surface instead of splitting the viewport", async ({ page, request }) => {
  await control(request, "reset", { manySessions: 24 });
  for (let index = 0; index < 24; index++) await control(request, "session", {
    id: `${MACHINE}:extension:extra-${index}`, patch: { activity: "waiting_permission" },
  });
  await login(page);
  await setCompletionWatch(page, true);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await page.locator("#notifications-tab").click();
  await expect(page.locator(".notification-row")).toHaveCount(25);
  await expect(page.locator(".notification-list")).toHaveCount(2);
  const scroller = page.locator(".notifications-scroll");
  expect(await scroller.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  const completed = page.locator(".notification-completed");
  await completed.scrollIntoViewIfNeeded();
  await expect(completed).toBeInViewport();
  expect(await scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  expect(await page.locator(".notification-list").evaluateAll(elements =>
    elements.every(element => element.scrollHeight <= element.clientHeight + 1))).toBe(true);
  await completed.getByRole("button", { name: "Dismiss notification for Payments API" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".notification-row")).toHaveCount(24);
  await checkOverflow(page);
});

test("long titles fit a short viewport without hiding actions", async ({ page, request }) => {
  await page.setViewportSize({ width: 568, height: 320 });
  const title = "Review the generated comparison report and choose which training run should be retained for the next evaluation";
  await control(request, "session", { id: DOCS, patch: { activity: "waiting_input", title } });
  await login(page);
  await page.locator("#notifications-tab").click();
  const item = page.locator(`.notification-item[data-session-id="${DOCS}"]`);
  await item.scrollIntoViewIfNeeded();
  await expect(item).toBeInViewport();
  await expect(item.locator(".notification-title")).toHaveText(title);
  await checkOverflow(page);
  await item.click();
  await expect(page.locator(".conversation-heading h1")).toHaveText(title);
});
