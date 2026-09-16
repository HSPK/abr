import { test, expect } from "@playwright/test";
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
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events .event.user")).toBeVisible();
}
async function inspect(page, width = 1440) {
  if (width < 820) await page.locator("#workspace-menu-toggle").click();
  await page.locator("#inspector-toggle").click();
}

for (const width of [1440, 390]) {
  test(`routine lifecycle belongs in session details rather than chat at ${width}px`, async ({ page, request }, info) => {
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
    await expect(page.locator("#session-activity-list li")).toHaveCount(6);
    await expect(page.locator("#session-activity-list strong")).toHaveText([
      "Copilot session ended", "Extension disconnected", "Extension disconnected", "Model changed", "Session renamed", "Turn finished",
    ]);
    await expect(page.locator("#session-activity")).toContainText("Copilot may still be running");
    await expect(page.locator("#session-activity")).toContainText("From loaded history.");
    expect(historyReads).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("session-lifecycle-details.png") });
    const response = await page.request.get(`/api/sessions/${encodeURIComponent(PAYMENTS)}/events?tail=true&compact=true&limit=100`);
    const history = await response.json();
    expect(history.events.filter(({ event }) => event.type === "session.shutdown")).toHaveLength(2);
    expect(history.events.find(({ event }) => event.type === "bridge.detached").event.data.reason).toBe("extension_stop");
  });
}

test("unexpected shutdowns, errors and permissions remain actionable without raw event labels", async ({ page, request }) => {
  await control(request, "reset");
  for (const [type, data] of [
    ["session.shutdown", { shutdownType: "error", errorReason: "Example shutdown failure" }],
    ["session.error", { message: "Example session failure" }],
    ["permission.requested", { requestId: "permission", permissionRequest: { kind: "shell" } }],
    ["user_input.requested", { requestId: "input" }],
    ["session.shutdown", { agentId: "child", shutdownType: "error", errorReason: "Child failure" }],
  ]) await control(request, "events", { type, data });
  await login(page);
  await expect(page.locator("#events .activity-entry.error")).toHaveCount(3);
  await expect(page.locator("#events .activity-entry.permission")).toHaveCount(2);
  const shutdown = page.locator("#events .activity-entry").filter({ hasText: "Copilot session ended unexpectedly" });
  await shutdown.locator("summary").click();
  await expect(shutdown.locator("pre")).toContainText("Example shutdown failure");
  await expect(page.locator("#events")).toContainText("Subagent ended unexpectedly");
  await expect(page.locator("#events")).not.toContainText("session.shutdown");
  await inspect(page);
  await expect(page.locator("#session-activity-list li")).toHaveCount(2);
  await expect(page.locator("#session-activity-list")).not.toContainText("Child failure");
});

test("session activity updates only the open inspector, stays bounded and clears across sessions", async ({ page, request }) => {
  await control(request, "reset");
  await login(page);
  await control(request, "events", { count: 30, type: "session.idle" });
  const response = await page.request.get(`/api/sessions/${encodeURIComponent(PAYMENTS)}/events?tail=true&compact=true&limit=1`);
  const history = await response.json();
  await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-synced-through"))).toBeGreaterThanOrEqual(history.highWatermark);
  await expect(page.locator("#session-activity-list li")).toHaveCount(0);
  await inspect(page);
  await expect(page.locator("#session-activity-list li")).toHaveCount(12);
  await control(request, "events", { type: "bridge.detached", data: { reason: "extension_stop" } });
  await expect(page.locator("#session-activity-list strong").first()).toHaveText("Extension disconnected");
  await expect(page.locator("#session-activity-list li")).toHaveCount(12);
  await page.locator("#inspector-close").click();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#session-activity-list li")).toHaveCount(0);
  await inspect(page);
  await expect(page.locator("#session-activity-empty")).toBeVisible();
  await page.locator("#inspector-close").click();
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#session-activity-list li")).toHaveCount(0);
});
