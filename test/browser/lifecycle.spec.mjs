import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";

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
  await expect(page.locator("#events .event.user").first()).toBeVisible();
}
async function inspect(page, width = 1440) {
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
}

for (const width of [1440, 390]) {
  test(`routine lifecycle stays in native history without cluttering Info at ${width}px`, async ({ page, request }, info) => {
    await control(request, "reset");
    for (const [type, data] of [
      ["session.idle", {}],
      ["session.title_changed", { title: "Lifecycle fixture" }],
      ["session.model_change", { newModel: "next-model" }],
      ["session.shutdown", { shutdownType: "extension_stop" }],
      ["bridge.detached", { reason: "extension_stop" }],
      ["session.shutdown", { shutdownType: "routine" }],
    ]) await control(request, "events", { type, data });
    await page.setViewportSize({ width, height: 1000 });
    await login(page);
    await expect(page.locator("#events .activity-entry:not(.tool-call)")).toHaveCount(0);
    await expect(page.locator("#events")).not.toContainText("session.shutdown");
    await expect(page.locator("#events")).not.toContainText("bridge.detached");
    await expect(page.locator("#events")).not.toContainText("Agent is idle");
    let historyReads = 0;
    page.on("request", (request) => { if (new URL(request.url()).pathname.endsWith("/events")) historyReads++; });
    await inspect(page, width);
    await expect(page.locator("#session-activity")).toHaveCount(0);
    await expect(page.locator("#session-inspector")).not.toContainText("From loaded history.");
    expect(historyReads).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("session-lifecycle-details.png") });
    const response = await page.request.get(`/api/sessions/${encodeURIComponent(PAYMENTS)}/events?tail=true&compact=true&limit=100`);
    const history = await response.json();
    expect(history.events.filter(({ event }) => event.type === "session.shutdown")).toHaveLength(2);
    expect(history.events.find(({ event }) => event.type === "bridge.detached").event.data.reason).toBe("extension_stop");
  });
}

for (const width of [1440, 390]) test(`session errors share the compact connection notification style at ${width}px`, async ({ page, request }, info) => {
  await control(request, "reset");
  await page.setViewportSize({ width, height: 1000 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await control(request, "events", { type: "user.message", data: {
    content: "<system_notification>\nThe Visual Studio Code connection is available again. IDE tools are working again.\n</system_notification>",
  } });
  const failure = `Example session failure\n<aside>Plain text, not markup</aside>\n${"long-error-detail-".repeat(80)}`;
  for (const [type, data] of [
    ["session.shutdown", { shutdownType: "error", errorReason: "Example shutdown failure" }],
    ["session.error", { message: failure, privateMetadata: "Do not render private metadata" }],
    ["permission.requested", { requestId: "permission", permissionRequest: { kind: "shell" } }],
    ["user_input.requested", { requestId: "input" }],
    ["session.shutdown", { agentId: "child", shutdownType: "error", errorReason: "Child failure" }],
  ]) await control(request, "events", { type, data });
  await login(page);
  const errors = page.locator("#events .activity-entry.error");
  const connection = page.locator("#events .event").filter({ has: page.locator("summary", { hasText: "VS Code reconnected" }) });
  const appearance = row => row.evaluate(element => {
    const styles = (target, properties) => {
      const style = getComputedStyle(target);
      return Object.fromEntries(properties.map(property => [property, style[property]]));
    };
    return {
      row: styles(element, ["paddingTop", "paddingBottom", "paddingLeft", "paddingRight", "borderBottomWidth", "backgroundColor", "fontSize"]),
      wrapper: styles(element.parentElement, ["backgroundColor"]),
      summary: styles(element.querySelector("summary"), ["fontSize", "fontWeight", "color", "alignItems", "gap", "minHeight"]),
      label: styles(element.querySelector(".automatic-input-label"), ["color"]),
      preview: styles(element.querySelector(".automatic-input-preview"), ["color", "textOverflow", "whiteSpace"]),
      chevron: styles(element.querySelector(".automatic-input-chevron"), ["width", "height", "transitionDuration"]),
    };
  });
  await expect(errors).toHaveCount(3);
  await expect(errors.locator('[data-input-kind="notification"]')).toHaveCount(3);
  await expect(errors.locator(".event-header, summary time")).toHaveCount(0);
  await expect(page.locator("#events .activity-entry.permission")).toHaveCount(0);
  const reference = await appearance(connection);
  for (const [index, title, detail] of [
    [0, "Copilot session ended unexpectedly", "Example shutdown failure"],
    [1, "Copilot session error", failure],
    [2, "Subagent ended unexpectedly", "Child failure"],
  ]) {
    const notice = errors.nth(index);
    await expect(notice.locator("summary")).toHaveText(`Notification${title}`);
    await expect(notice.locator("pre")).toBeHidden();
    expect(await appearance(notice)).toEqual(reference);
    await notice.locator("summary").click();
    await expect(notice.locator("pre")).toContainText(detail);
    await expect(notice.locator("time")).toBeVisible();
    expect(await notice.locator("pre").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await expect(notice.locator("aside")).toHaveCount(0);
    await expect(notice).not.toContainText("Do not render private metadata");
    await notice.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(notice.locator("pre")).toBeHidden();
  }
  await page.screenshot({ path: info.outputPath("compact-session-notifications.png"), animations: "disabled" });
  const error = errors.nth(1);
  await error.locator("summary").click();
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#events")).toContainText("Documentation build");
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(error.locator("pre")).toBeVisible();
  await expect(error.locator("pre")).toContainText(failure);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.locator("#events")).not.toContainText("session.shutdown");
  await inspect(page);
  await expect(page.locator("#session-activity")).toHaveCount(0);
});

test("live activity does not recreate the removed Info activity section", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await control(request, "events", { count: 30, type: "session.idle" });
  const response = await page.request.get(`/api/sessions/${encodeURIComponent(PAYMENTS)}/events?tail=true&compact=true&limit=1`);
  const history = await response.json();
  await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-synced-through"))).toBeGreaterThanOrEqual(history.highWatermark);
  await expect(page.locator("#session-activity-list li")).toHaveCount(0);
  await inspect(page);
  await expect(page.locator("#session-activity")).toHaveCount(0);
  await control(request, "events", { type: "bridge.detached", data: { reason: "extension_stop" } });
  await expect(page.locator("#session-activity")).toHaveCount(0);
  await page.locator("#inspector-close").click();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#session-activity-list li")).toHaveCount(0);
  await inspect(page);
  await expect(page.locator("#session-activity")).toHaveCount(0);
  await page.locator("#inspector-close").click();
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#session-activity-list li")).toHaveCount(0);
});
