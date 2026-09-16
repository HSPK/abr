import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".subagent-task").first()).toBeVisible();
}
test.beforeEach(async ({ request }) => { await control(request, "reset", { subagents: true }); });

test("subagents use name-only capsules with metadata and state independent of the launch tool", async ({ page, request }, info) => {
  const detailRequests = [];
  page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailRequests.push(request.url()); });
  await login(page);
  const task = page.locator(".subagent-task");
  const badge = task.locator(".tool-badge");
  await expect(task).toHaveCount(1);
  await expect(task).toHaveClass(/tool-call/);
  await expect(task).toHaveText("API reviewer");
  await expect(task).toHaveAttribute("data-agent-status", "Working");
  expect(await task.getAttribute("data-tool-call-id")).toBeNull();
  await expect(task.locator(".badge, .subagent-context, .agent-label")).toHaveCount(0);
  await expect(badge.locator("strong.tool-name")).toHaveText("API reviewer");
  await expect(badge).toHaveAttribute("aria-haspopup", "dialog");
  await expect(badge).toHaveAttribute("aria-expanded", "false");
  const childMessage = page.locator('.event[data-speaker="subagent"]');
  await expect(childMessage.locator(".event-label")).toHaveCount(0);
  await expect(page.locator('.speaker-row[data-agent-id="review-worker"] .event-label')).toHaveText("API reviewer");
  await expect(page.locator(".event.agent-message")).toHaveCount(0);
  await expect(page.locator('.speaker-row[data-agent-id="review-worker"] .agent-label')).toHaveCount(0);
  expect(await page.locator('.speaker-row[data-agent-id="review-worker"]').evaluate((row) => {
    const center = (selector) => { const rect = row.querySelector(selector).getBoundingClientRect(); return rect.top + rect.height / 2; };
    return [center(".event-label") - center(".message-avatar"), center("time") - center(".message-avatar")];
  })).toEqual([0, 0]);
  await expect(page.locator(".event.user")).toHaveCount(1);
  await expect(page.locator("#events")).not.toContainText("Inspect the database adapter.");
  await expect(page.locator("#events")).not.toContainText("Agent input");
  await expect(page.locator('.tool-call[data-tool-call-id="child-view"] .tool-badge')).toHaveText("view");
  await expect(page.locator(".tool-agent-mark")).toHaveCount(0);
  await expect(page.locator("#events .tool-badge")).toHaveText(["task", "API reviewer", "view"]);
  const rootTool = page.locator('.tool-call[data-tool-call-id="launch-review"]');
  await expect(rootTool).toHaveCount(1);
  await expect(rootTool).toHaveAttribute("data-tool-status", "Completed");
  await expect(task).toHaveAttribute("data-tool-color", await rootTool.getAttribute("data-tool-color"));
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect.poll(async () => {
    const launch = await rootTool.locator(".tool-badge").boundingBox();
    const agent = await badge.boundingBox();
    return Math.abs(launch.y - agent.y) < 1 && agent.x >= launch.x + launch.width;
  }).toBe(true);
  await badge.hover();
  await expect(page.locator("#tool-preview .tool-status")).toHaveText("Working");
  await expect(page.locator("#tool-preview .tool-duration")).not.toHaveText("Time unavailable");
  await expect(page.locator("#tool-preview")).not.toContainText("Review data access and API behavior");
  await expect(page.locator("#tool-preview")).not.toContainText("Background agent launched");
  expect(detailRequests).toHaveLength(0);
  const before = await page.locator("#events").evaluate((element) => ({ height: element.scrollHeight, top: element.scrollTop }));
  await badge.evaluate((element) => { element.dataset.preserved = "true"; });
  await badge.click();
  await expect(badge).toHaveAttribute("aria-expanded", "true");
  await expect(rootTool.locator(".tool-badge")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#tool-preview")).toBeHidden();
  await expect(page.locator("#tool-dialog")).toHaveAttribute("data-agent-id", "review-worker");
  await expect(page.locator("#tool-dialog-title")).toHaveText("API reviewer");
  await expect(page.locator("#tool-dialog .agent-details")).toContainText("Review data access and API behavior");
  await expect(page.locator("#tool-dialog .agent-details .badge")).toHaveText("Working");
  await expect(page.locator("#tool-dialog .tool-status")).toHaveText("Completed");
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("Background agent launched");
  expect(detailRequests).toHaveLength(1);
  expect(await page.locator("#events").evaluate((element) => ({ height: element.scrollHeight, top: element.scrollTop }))).toEqual(before);
  await page.screenshot({ path: info.outputPath("subagent-task-dialog.png") });
  await control(request, "events", { type: "subagent.completed", data: {
    agentId: "review-worker", toolCallId: "launch-review", agentName: "general-purpose", agentDisplayName: "API reviewer", durationMs: 1234,
  } });
  await expect(page.locator("#tool-dialog .agent-details .badge")).toHaveText("Completed");
  await expect(task).toHaveText("API reviewer");
  await expect(badge).toHaveAttribute("data-preserved", "true");
  await expect(badge).toHaveAttribute("aria-expanded", "true");
  await expect(rootTool.locator(".tool-badge")).toHaveAttribute("aria-expanded", "false");
  expect(detailRequests).toHaveLength(1);
  await page.locator("#tool-dialog-close").click();
  await expect(badge).toBeFocused();
  await expect(badge).toHaveAttribute("aria-expanded", "false");
  await expect(task).toHaveCount(1);
  await expect(task).toHaveAttribute("data-agent-status", "Completed");
  await badge.hover();
  await expect(page.locator("#tool-preview .tool-status")).toHaveText("Completed");
  await expect(page.locator("#tool-preview .tool-duration")).toHaveText("1.2 s");
  expect(detailRequests).toHaveLength(1);
  await badge.press("Enter");
  await expect(page.locator("#tool-dialog .agent-details .badge")).toHaveText("Completed");
  expect(detailRequests).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(badge).toBeFocused();
  await page.locator("#sessions-tab").hover();
  await page.screenshot({ path: info.outputPath("named-subagent-timeline.png") });
});

for (const width of [1440, 390]) {
  test(`subagent names identify tools and responses without internal instructions at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 1200 });
    await login(page);
    await control(request, "events", { type: "assistant.message", prefix: "Final child reply", data: {
      agentId: "review-worker", agentName: "general-purpose", agentDisplayName: "API reviewer", phase: "final",
    } });
    await expect(page.locator('.event[data-speaker="subagent"] .event-label')).toHaveText("API reviewer");
    await expect(page.locator(".event.agent-message")).toHaveCount(0);
    await expect(page.locator('.speaker-row[data-agent-id="review-worker"] .event-label')).toHaveText("API reviewer");
    await expect(page.locator("#events .agent-label")).toHaveCount(0);
    await page.evaluate(async () => { await document.fonts.ready; });
    const headings = await page.locator("#events .event-header").evaluateAll((headers) => headers.map((header) => {
      const name = header.querySelector(".event-label"), time = header.querySelector("time");
      const avatar = header.parentElement.querySelector(".message-avatar");
      const center = (element) => { const rect = element.getBoundingClientRect(); return rect.top + rect.height / 2; };
      return { sameLine: name.parentElement === time.parentElement, adjacent: name.nextElementSibling === time,
        nameOffset: center(name) - center(avatar), timeOffset: center(time) - center(avatar) };
    }));
    expect(headings.length).toBeGreaterThan(3);
    expect(headings.every((heading) => heading.sameLine && heading.adjacent && heading.nameOffset === 0 && heading.timeOffset === 0)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.mouse.move(0, 0);
    await expect(page.locator("#tool-preview")).toBeHidden();
    await page.screenshot({ path: info.outputPath("consistent-subagent-headings.png") });
  });
}

test("incoming handoff instructions remain recorded without creating messages or hydration requests", async ({ page, request }) => {
  await login(page);
  const detailReads = [];
  page.on("request", (request) => { if (/\/events\/[^/?]+$/.test(new URL(request.url()).pathname)) detailReads.push(request.url()); });
  const headings = await page.locator("#events .event-label").allTextContents();
  const payload = "Take over FINAL ".repeat(200);
  await control(request, "events", { type: "user.message", prefix: payload, data: { agentId: "1698eaa3-fixture" } });
  const response = await page.request.get(`/api/sessions/${encodeURIComponent(PAYMENTS)}/events?tail=true&compact=true&limit=1`);
  expect(response.ok()).toBe(true);
  const history = await response.json();
  expect(history.events[0].event.type).toBe("user.message");
  expect(history.events[0].event.data.agentId).toBe("1698eaa3-fixture");
  expect(history.events[0].event.data.content).toContain("Take over FINAL");
  await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-synced-through"))).toBeGreaterThanOrEqual(history.highWatermark);
  expect(await page.locator("#events .event-label").allTextContents()).toEqual(headings);
  await expect(page.locator("#events")).not.toContainText("Take over FINAL");
  await expect(page.locator("#events")).not.toContainText("Subagent 1698eaa3");
  await expect(page.locator("#events")).not.toContainText("Agent input");
  await expect(page.locator(".message-marker")).toHaveCount(1);
  expect(detailReads).toHaveLength(0);
});

for (const launch of ["unknown", "ambiguous"]) {
  test(`subagent metadata with an ${launch} launch does not guess a tool target`, async ({ page, request }) => {
    const detailRequests = [];
    page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailRequests.push(request.url()); });
    if (launch === "ambiguous") {
      for (const agentId of ["first-parent", "second-parent"]) {
        await control(request, "events", { type: "tool.execution_start", data: { agentId, toolCallId: "outside-window", toolName: "task" } });
      }
    }
    await control(request, "events", { type: "subagent.started", data: {
      agentId: "unmapped-worker", toolCallId: "outside-window", agentDisplayName: "Independent reviewer", agentDescription: "Standalone observed subagent",
    } });
    await login(page);
    const task = page.locator('.subagent-task[data-agent-id="unmapped-worker"]');
    const badge = task.locator(".tool-badge");
    await expect(task).toHaveText("Independent reviewer");
    await badge.hover();
    await expect(page.locator("#tool-preview .tool-status")).toHaveText("Working");
    await badge.click();
    await expect(page.locator("#tool-dialog")).toHaveAttribute("data-agent-id", "unmapped-worker");
    await expect(page.locator("#tool-dialog-title")).toHaveText("Independent reviewer");
    await expect(page.locator("#tool-dialog .agent-details")).toContainText("Standalone observed subagent");
    await expect(page.locator("#tool-dialog .agent-invocation-note")).toContainText("could not be matched");
    await expect(page.locator("#tool-dialog .tool-body")).toHaveCount(0);
    expect(detailRequests).toHaveLength(0);
    await page.keyboard.press("Escape");
    await expect(badge).toBeFocused();
  });
}

test("a reused capsule opens its latest metadata and newly associated launch", async ({ page, request }) => {
  const detailRequests = [];
  page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailRequests.push(request.url()); });
  await control(request, "events", { type: "subagent.started", data: {
    agentId: "late-worker", toolCallId: "late-launch", agentDisplayName: "Initial reviewer",
  } });
  await login(page);
  const task = page.locator('.subagent-task[data-agent-id="late-worker"]');
  const badge = task.locator(".tool-badge");
  await badge.evaluate((element) => { element.dataset.preserved = "true"; });
  await badge.click();
  await expect(page.locator("#tool-dialog .agent-invocation-note")).toBeVisible();
  await page.keyboard.press("Escape");
  await control(request, "events", { type: "tool.execution_start", data: {
    toolCallId: "late-launch", toolName: "task", arguments: "Launch the late reviewer", detailsCaptured: true,
  } });
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "late-launch", success: true, output: "The late reviewer is running", detailsCaptured: true,
  } });
  await control(request, "events", { type: "subagent.selected", data: {
    agentId: "late-worker", agentDisplayName: "Database <reviewer>", agentDescription: "Review <b>query safety</b>",
  } });
  await expect(badge).toHaveText("Database <reviewer>");
  await expect(badge).toHaveAttribute("data-preserved", "true");
  await expect(badge.locator("reviewer")).toHaveCount(0);
  expect(detailRequests).toHaveLength(0);
  await badge.click();
  await expect(page.locator("#tool-dialog-title")).toHaveText("Database <reviewer>");
  await expect(page.locator("#tool-dialog .agent-details")).toContainText("Review <b>query safety</b>");
  await expect(page.locator("#tool-dialog .agent-details b")).toHaveCount(0);
  await expect(page.locator("#tool-dialog .agent-details .badge")).toHaveText("Working");
  await expect(page.locator("#tool-dialog .tool-status")).toHaveText("Completed");
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("The late reviewer is running");
  expect(detailRequests).toHaveLength(1);
});

test("working subagents have local clocks and clear previews on session selection", async ({ page }) => {
  const detailRequests = [];
  page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailRequests.push(request.url()); });
  await login(page);
  const badge = page.locator(".subagent-task .tool-badge");
  await page.keyboard.press("Tab");
  await badge.focus();
  await expect(page.locator("#tool-preview .tool-status")).toHaveText("Working");
  await expect(badge).toHaveAttribute("aria-describedby", "tool-preview");
  const elapsed = await page.locator("#tool-preview .tool-duration").textContent();
  expect(elapsed).not.toBe("Time unavailable");
  await expect(page.locator("#tool-preview .tool-duration")).not.toHaveText(elapsed);
  expect(detailRequests).toHaveLength(0);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#tool-preview")).toBeHidden();
  await expect(page.locator("#tool-preview")).toBeEmpty();
});

for (const { state, type, data, duration } of [
  { state: "Failed", type: "subagent.failed", data: { durationMs: 4321, error: "Child review failed" }, duration: "4.3 s" },
  { state: "Cancelled", type: "subagent.completed", data: { durationMs: 0, cancelled: true }, duration: "0 ms" },
  { state: "Completed", type: "subagent.completed", data: {}, duration: /^\d+(?:\.\d+)? (ms|s)$/ },
]) {
  test(`${state.toLowerCase()} subagent previews use recorded timing without fetching launch details`, async ({ page, request }) => {
    const detailRequests = [];
    page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailRequests.push(request.url()); });
    await login(page);
    const task = page.locator(".subagent-task");
    const badge = task.locator(".tool-badge");
    const color = await task.getAttribute("data-tool-color");
    await badge.hover();
    await expect(page.locator("#tool-preview .tool-status")).toHaveText("Working");
    await control(request, "events", { type, data: { agentId: "review-worker", toolCallId: "launch-review", ...data } });
    await expect(task).toHaveAttribute("data-agent-status", state);
    await expect(task).toHaveText("API reviewer");
    await expect(task).toHaveAttribute("data-tool-color", color);
    await expect(page.locator("#tool-preview .tool-status")).toHaveText(state);
    await expect(page.locator("#tool-preview .tool-duration")).toHaveText(duration);
    await expect(page.locator("#tool-preview")).not.toContainText("Child review failed");
    const elapsed = await page.locator("#tool-preview .tool-duration").textContent();
    await page.waitForTimeout(1100);
    await expect(page.locator("#tool-preview .tool-duration")).toHaveText(elapsed);
    expect(detailRequests).toHaveLength(0);
  });
}

test("subagent capsules wrap with tools without prefixes or duplicate launch identities", async ({ page, request }) => {
  for (let index = 1; index <= 12; index++) {
    await control(request, "events", { type: "subagent.started", data: { agentId: `review-${index}`, agentDisplayName: `Reviewer ${index}` } });
  }
  await login(page);
  await expect(page.locator(".subagent-task")).toHaveCount(13);
  await page.evaluate(async () => { await document.fonts.ready; });
  const rows = () => page.locator('.subagent-task[data-agent-id^="review-"]:not([data-agent-id="review-worker"]) .tool-badge')
    .evaluateAll((badges) => new Set(badges.map((badge) => Math.round(badge.getBoundingClientRect().top))).size);
  const wideRows = await rows();
  expect(wideRows).toBeLessThan(12);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(rows).toBeGreaterThan(wideRows);
  await expect(page.locator(".subagent-task")).toHaveCount(13);
  await expect(page.locator("#events .tool-call[data-tool-call-id]")).toHaveCount(2);
  await expect(page.locator(".tool-agent-mark")).toHaveCount(0);
  expect(await page.locator(".subagent-task").evaluateAll((tasks) => tasks.every((task) => {
    const badge = task.querySelector(".tool-badge");
    return badge.childElementCount === 1 && badge.firstElementChild.matches("strong.tool-name") && task.textContent === badge.textContent;
  }))).toBe(true);
  expect(await page.locator("#events").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});
