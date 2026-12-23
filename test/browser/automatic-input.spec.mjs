import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
for (const width of [1440, 390]) test(`scheduled inputs and system notices stay folded inside user messages at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { toolBadges: ["view", "bash"] });
  await control(request, "events", { id: PAYMENTS, type: "user.message", data: { content: "[Scheduled prompt #3]\nCheck the build status.\nKeep the complete output available." } });
  await control(request, "events", { id: PAYMENTS, type: "user.message", data: { content: "<system_notification>\nThe Visual Studio Code connection is available again. IDE tools are working again.\n</system_notification>" } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const scheduledMessage = page.locator("#events .event.user").filter({ has: page.locator('[data-input-kind="scheduled"]') });
  const scheduled = scheduledMessage.locator('[data-input-kind="scheduled"]');
  const notificationMessage = page.locator("#events .event.user").filter({ has: page.locator('[data-input-kind="notification"]') });
  const notification = notificationMessage.locator(':scope > [data-input-kind="notification"]');
  await expect(scheduled.locator("summary")).toHaveText("Scheduled prompt #3");
  const tool = page.locator("#events .tool-toggle");
  const appearance = control => control.evaluate(element => {
    const icon = [...element.querySelectorAll("svg")].find(svg => svg.getClientRects().length);
    const marker = icon.getBoundingClientRect(), label = element.querySelector(".tool-name");
    const box = label.getBoundingClientRect(), style = getComputedStyle(label);
    return { height: element.getBoundingClientRect().height, markerX: marker.x, markerWidth: marker.width,
      icon: icon.querySelector("path").getAttribute("d"), rotation: getComputedStyle(icon).rotate,
      labelX: box.x, font: style.font, color: style.color,
      centerOffset: marker.y + marker.height / 2 - (box.y + box.height / 2) };
  });
  const collapsed = await appearance(tool);
  for (const notice of [scheduled, notification]) {
    expect(await appearance(notice.locator("summary"))).toEqual(collapsed);
  }
  for (const message of [scheduledMessage, notificationMessage]) {
    await expect(message.locator(":scope > .event-header .event-label")).toHaveText("Fixture User");
    await expect(message.locator(":scope > .event-header time")).toBeVisible();
    await expect(message.locator(":scope > .message-avatar")).toBeVisible();
  }
  await expect(scheduled.locator("pre")).toBeHidden();
  await expect(notification.locator("summary")).toContainText("VS Code reconnected");
  await expect(notification.locator("pre")).toBeHidden();
  await notification.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("compact-automatic-input.png"), animations: "disabled" });
  await scheduled.evaluate(details => {
    window.noticeFolds = [];
    details.addEventListener("toggle", () => {
      const open = details.open;
      const sample = () => {
        if (open !== details.open) return;
        const opacity = Number(getComputedStyle(details, "::details-content").opacity);
        if (opacity > 0 && opacity < 1) window.noticeFolds.push(open);
        else if (opacity !== Number(open)) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
  });
  await scheduled.locator("summary").click();
  await expect(scheduled.locator("pre")).toBeVisible();
  await expect(scheduled.locator("pre")).toContainText("Keep the complete output available.");
  await expect(scheduledMessage.locator(".event-header")).toHaveCount(1);
  await notification.locator("summary").click();
  await expect(notification.locator("pre")).toContainText("IDE tools are working again.");
  await expect(notification.locator("pre")).not.toContainText("<system_notification>");
  await expect(notificationMessage.locator("time")).toHaveCount(1);
  await tool.click();
  await expect(tool.locator(".icon-forward")).toHaveCSS("rotate", "90deg");
  const expanded = await appearance(tool);
  expect(expanded.rotation).not.toBe(collapsed.rotation);
  for (const notice of [scheduled, notification]) expect(await appearance(notice.locator("summary"))).toEqual(expanded);
  await scheduled.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(scheduled.locator("pre")).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.noticeFolds)).toEqual([true, false]);
});
