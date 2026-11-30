import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
for (const width of [1440, 390]) test(`scheduled inputs collapse and system notices stay compact at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset");
  await control(request, "events", { id: PAYMENTS, type: "user.message", data: { content: "[Scheduled prompt #3]\nCheck the build status.\nKeep the complete output available." } });
  await control(request, "events", { id: PAYMENTS, type: "user.message", data: { content: "<system_notification>\nThe Visual Studio Code connection is available again. IDE tools are working again.\n</system_notification>" } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const scheduled = page.locator('[data-input-kind="scheduled"]');
  const notification = page.locator('[data-input-kind="notification"]');
  await expect(scheduled.locator("summary")).toHaveText("Scheduled prompt #3");
  const centers = await scheduled.locator("summary").evaluate(summary => {
    const arrow = summary.querySelector("svg").getBoundingClientRect();
    const label = summary.querySelector(".automatic-input-label").getBoundingClientRect();
    return Math.abs(arrow.y + arrow.height / 2 - label.y - label.height / 2);
  });
  expect(centers).toBeLessThan(1);
  await expect(scheduled.locator("pre")).toBeHidden();
  await expect(notification.locator("summary")).toContainText("VS Code reconnected");
  await expect(notification.locator("pre")).toBeHidden();
  await expect(notification.locator("xpath=..").locator(".event-header")).toHaveCount(0);
  await notification.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("compact-automatic-input.png"), animations: "disabled" });
  await scheduled.locator("summary").click();
  await expect(scheduled.locator("pre")).toContainText("Keep the complete output available.");
  await notification.locator("summary").click();
  await expect(notification.locator("pre")).toContainText("IDE tools are working again.");
  await expect(notification.locator("pre")).not.toContainText("<system_notification>");
  await scheduled.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(scheduled.locator("pre")).toBeHidden();
});
