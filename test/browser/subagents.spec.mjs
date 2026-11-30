import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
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
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".subagent-task").first()).toBeVisible();
}
test.beforeEach(async ({ request }) => { await control(request, "reset", { subagents: true }); });

const ELAPSED_RE = /^(?:\d+h \d+m )?(?:\d+m )?\d+s$/;

test("subagents render borderless single-line rows, lazy-load conversation history on open, and show details in a header popover", async ({ page, request }, info) => {
  const detailRequests = [];
  const subagentHistoryRequests = [];
  const mainTimelineResponses = [];
  page.on("request", (req) => {
    const url = req.url();
    if (url.includes("/tool-calls/")) detailRequests.push(url);
    if (url.includes("/events?") && (url.includes("agentId=") || url.includes("parentToolCallId="))) subagentHistoryRequests.push(url);
  });
  page.on("response", async (res) => {
    const url = res.url();
    if ((url.includes("/bootstrap?") || url.includes("/sync?")) && res.status() === 200) {
      const body = await res.json().catch(() => null);
      if (body?.events?.events) mainTimelineResponses.push({ url, events: body.events.events });
    }
  });
  await login(page);
  const task = page.locator(".subagent-task");
  const row = task.locator(".subagent-row-button");
  await expect(task).toHaveCount(1);
  await expect(task).toHaveAttribute("data-agent-status", "Working");
  await expect(task).toHaveAttribute("data-progress", "running");
  expect(await task.getAttribute("data-tool-call-id")).toBeNull();
  await expect(row.locator(".subagent-icon")).toHaveCount(1);
  await expect(row.locator(".subagent-name")).toHaveText("API reviewer");
  await expect(row.locator(".subagent-progress")).toHaveText("Review data access and API behavior");
  await expect(row.locator(".subagent-elapsed")).toHaveText(ELAPSED_RE);
  expect(mainTimelineResponses.length).toBeGreaterThan(0);
  for (const response of mainTimelineResponses) {
    expect(response.url).toContain("excludeSubagents=true");
    expect(response.events.filter((entry) => !entry.event.type.startsWith("subagent.") && (entry.event.data?.agentId || entry.event.data?.parentToolCallId))).toHaveLength(0);
  }
  expect(subagentHistoryRequests).toHaveLength(0);
  expect(await row.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe("0px");
  const sessionTimer = page.locator("#events .running-elapsed").first();
  await expect(sessionTimer).toBeVisible();
  const sessionTimerStyle = await sessionTimer.evaluate((el) => {
    const s = getComputedStyle(el);
    return { fontFamily: s.fontFamily, fontSize: s.fontSize };
  });
  expect(await row.locator(".subagent-elapsed").evaluate((el) => getComputedStyle(el).fontFamily)).toBe(sessionTimerStyle.fontFamily);
  await expect(row).toHaveCSS("font-size", "13px");
  await expect(row.locator(".subagent-progress")).toHaveCSS("font-size", "12px");
  await expect(row.locator(".subagent-elapsed")).toHaveCSS("font-size", sessionTimerStyle.fontSize);
  // Subagent icon horizontal center aligns with runner marker across all runner styles.
  const iconCenter = (locator) => locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left + r.width / 2;
  });
  const subagentIconCenter = await iconCenter(row.locator(".subagent-icon"));
  const runningMarkCenter = await iconCenter(page.locator("#events .running-row .running-mark").first());
  expect(Math.abs(subagentIconCenter - runningMarkCenter)).toBeLessThanOrEqual(0.5);
  for (const style of ["beacon", "arc", "shimmer", "dots"]) {
    await page.evaluate((next) => {
      document.querySelector("#events .running-row")?.setAttribute("data-running-style", next);
      document.querySelector("#events .running-row .running-mark")?.setAttribute("data-running-style", next);
    }, style);
    const center = await iconCenter(page.locator("#events .running-row .running-mark").first());
    expect(Math.abs(subagentIconCenter - center), `alignment for style ${style}`).toBeLessThanOrEqual(0.5);
  }
  // Child events and subagent prompts stay collapsed out of the main conversation stream.
  await expect(page.locator('.event[data-speaker="subagent"]')).toHaveCount(0);
  await expect(page.locator('.speaker-row[data-agent-id="review-worker"]')).toHaveCount(0);
  await expect(page.locator('.tool-call[data-tool-call-id="child-view"]')).toHaveCount(0);
  await expect(page.locator(".event.user")).toHaveCount(1);
  await expect(page.locator("#events")).not.toContainText("Inspect the database adapter.");
  await expect(page.locator("#events")).not.toContainText("Agent input");
  await expect(page.locator("#events .tool-badge")).toHaveText(["task"]);
  const rootTool = page.locator('.tool-call[data-tool-call-id="launch-review"]');
  await expect(rootTool).toHaveCount(1);
  await expect(rootTool).toHaveAttribute("data-tool-status", "Completed");
  await row.hover();
  await expect(page.locator("#tool-preview")).toHaveCount(0);
  expect(detailRequests).toHaveLength(0);

  // Clicking the subagent row opens the Agents panel directly to its conversation history (no inline tag chips or description).
  await row.evaluate((element) => { element.dataset.preserved = "true"; });
  await row.click();
  const panel = page.locator("#session-tools-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAccessibleName("Agents");
  await expect(panel.locator(".subagent-detail-title h3")).toHaveText("API reviewer");
  await expect(panel.locator(".subagent-detail-elapsed")).toHaveText(ELAPSED_RE);
  await expect(panel.locator(".subagent-detail-meta")).toHaveCount(0);
  await expect(panel.locator(".subagent-detail-chips")).toHaveCount(0);
  await expect(panel.locator(".subagent-detail-desc")).toHaveCount(0);
  const subagentStream = panel.locator(".subagent-events");
  await expect(subagentStream.locator(".event.user .event-label")).toHaveText(["Prompt"]);
  await expect(subagentStream.locator(".event.user")).toContainText("Inspect the database adapter.");
  await expect(subagentStream.locator(".speaker-row .event-label")).toHaveText(["fixture-worker"]);
  await expect(subagentStream.locator(".tool-call .tool-name")).toHaveText(["view"]);
  await expect(subagentStream.locator(".event.assistant .markdown")).toContainText("Checking query behavior.");
  const subagentRunning = subagentStream.locator(".running-row");
  await expect(subagentRunning).toHaveCount(1);
  await expect(subagentRunning.locator(".running-elapsed")).toHaveText(ELAPSED_RE);
  await expect(subagentRunning.locator(".running-tool")).toHaveText("1 tool");
  // Root session turn progress does not leak into the subagent runner marker.
  await control(request, "session", {
    id: PAYMENTS,
    patch: {
      activity: "running",
      usage: {
        turn: {
          startedAt: new Date(Date.now() - 40_000).toISOString(),
          toolCount: 9,
          activeToolCount: 1,
          currentToolIndex: 9,
          currentToolName: "root_only_tool",
          inputTokens: 99000,
          outputTokens: 8800,
          reportedAt: new Date().toISOString(),
        },
      },
    },
  });
  await expect(subagentRunning.locator(".running-tool")).toHaveText("1 tool");
  await expect(subagentRunning.locator(".running-tokens")).toHaveCount(0);
  // Subagent's own active tool + token counts render in the exact same runner-marker format.
  await control(request, "events", { type: "tool.execution_start", data: {
    agentId: "review-worker", toolCallId: "child-bash-live", toolName: "bash",
    usageInputTokens: 3200, usageOutputTokens: 420, turnInputTokens: 3200, turnOutputTokens: 420,
  } });
  await expect(subagentRunning.locator(".running-tool")).toHaveText("#2 bash");
  await expect(subagentRunning.locator(".running-tokens")).toHaveText("\u21913.2k \u2193420");
  await control(request, "events", { type: "tool.execution_complete", data: {
    agentId: "review-worker", toolCallId: "child-bash-live", toolName: "bash", success: true,
  } });
  await expect(subagentRunning.locator(".running-tool")).toHaveText("2 tools");
  await expect(subagentRunning.locator(".running-tokens")).toHaveText("\u21913.2k \u2193420");
  expect(subagentHistoryRequests.length).toBeGreaterThanOrEqual(1);
  expect(subagentHistoryRequests[0]).toContain("agentId=review-worker");
  expect(detailRequests).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("subagent-panel-desktop.png"), animations: "disabled" });

  // Enabling Hide tool calls hides tool capsules inside both main timeline and subagent conversation, pinning settled tool groups.
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#hide-tool-calls-toggle").click();
  await page.keyboard.press("Escape");
  await expect(page.locator("#events .tool-call")).toHaveCount(0);
  await expect(page.locator("#events .tool-group-row").first()).toBeVisible();
  const groupMarkCenter = await iconCenter(page.locator("#events .tool-group-row .tool-group-mark").first());
  expect(Math.abs(subagentIconCenter - groupMarkCenter)).toBeLessThanOrEqual(0.5);
  await expect(subagentStream.locator(".tool-call")).toHaveCount(0);
  await expect(subagentStream.locator(".tool-group-row").first()).toBeVisible();
  await expect(subagentRunning.locator(".running-tool")).toHaveText("2 tools");
  await expect(subagentRunning.locator(".running-tokens")).toHaveText("\u21913.2k \u2193420");
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#hide-tool-calls-toggle").click();
  await page.keyboard.press("Escape");
  await expect(subagentStream.locator(".tool-call .tool-name").first()).toHaveText("view");

  // Details button in the header opens a popup with status, description, metadata, and "View launch call".
  await panel.getByRole("button", { name: "Subagent details", exact: true }).click();
  const popover = page.locator(".subagent-details-popover");
  await expect(popover).toBeVisible();
  await expect(popover.locator(".subagent-meta-status")).toHaveText("Working");
  await expect(popover.locator(".subagent-detail-desc")).toContainText("Review data access and API behavior");
  await page.screenshot({ path: info.outputPath("subagent-details-popover.png"), animations: "disabled" });
  await popover.locator(".subagent-launch-button").click();
  await expect(page.locator("#tool-dialog")).toBeVisible();
  expect(detailRequests).toHaveLength(0);
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("Background agent launched");
  expect(detailRequests).toHaveLength(1);
  await page.locator("#tool-dialog-close").click();
  await expect(page.locator("#tool-dialog")).toBeHidden();

  // Clicking a child tool inside the Agents panel also opens #tool-dialog on demand.
  await subagentStream.locator(".tool-call .tool-badge").first().click();
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await expect(page.locator("#tool-dialog-title")).toHaveText("view");
  await page.locator("#tool-dialog-close").click();

  // Live subagent completion updates both the timeline row and the open detail view.
  await control(request, "events", { type: "subagent.completed", data: {
    agentId: "review-worker", toolCallId: "launch-review", agentName: "general-purpose", agentDisplayName: "API reviewer", durationMs: 1234,
  } });
  await expect(task).toHaveAttribute("data-agent-status", "Completed");
  await expect(task).toHaveAttribute("data-progress", "completed");
  await expect(row.locator(".subagent-elapsed")).toHaveText("1s");
  await expect(row).toHaveAttribute("data-preserved", "true");
  await expect(panel.locator(".subagent-detail-elapsed")).toHaveText("1s");
  await expect(subagentStream.locator(".running-row")).toHaveCount(0);
  await panel.getByRole("button", { name: "Subagent details", exact: true }).click();
  await expect(page.locator(".subagent-details-popover .subagent-meta-status")).toHaveText("Completed");
  await page.keyboard.press("Escape");

  // Back button navigates to the Agents list; Escape closes the panel.
  await page.getByRole("button", { name: "Back to all agents", exact: true }).click();
  await expect(panel.locator(".agent-list-row").filter({ hasText: "API reviewer" })).toHaveCount(1);
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#theme-toggle").click();
  await page.keyboard.press("Escape");
  await panel.locator(".agent-list-row").filter({ hasText: "API reviewer" }).click();
  await expect(panel.locator(".subagent-detail")).toBeVisible();
  await page.screenshot({ path: info.outputPath("subagent-panel-dark.png"), animations: "disabled" });
});

for (const width of [1440, 390]) {
  test(`subagent child messages load lazily on open, stream live while open, and stop fetching when closed at ${width}px`, async ({ page, request }, info) => {
    const subagentRequests = [];
    page.on("request", (req) => {
      const url = req.url();
      if (url.includes("/events?") && (url.includes("agentId=") || url.includes("parentToolCallId="))) subagentRequests.push(url);
    });
    await page.setViewportSize({ width, height: 900 });
    await login(page);
    await control(request, "events", { type: "tool.execution_start", data: {
      agentId: "review-worker", toolCallId: "child-grep", toolName: "grep",
    } });
    const row = page.locator('.subagent-task[data-agent-id="review-worker"] .subagent-row-button');
    await expect(row.locator(".subagent-progress")).toHaveText("Review data access and API behavior");
    await control(request, "events", { type: "tool.execution_complete", data: {
      agentId: "review-worker", toolCallId: "child-grep", success: true,
    } });
    await control(request, "events", { type: "tool.execution_start", data: {
      agentId: "review-worker", toolCallId: "child-glob", toolName: "glob",
    } });
    await control(request, "events", { type: "tool.execution_complete", data: {
      agentId: "review-worker", toolCallId: "child-glob", success: true,
    } });
    await control(request, "events", { type: "assistant.message", prefix: "**Final child reply** with `inline_code`", data: {
      agentId: "review-worker", agentName: "general-purpose", agentDisplayName: "API reviewer", phase: "final",
    } });
    const latest = await (await page.request.get(`/api/sessions/${encodeURIComponent(PAYMENTS)}/events?tail=true&compact=true&limit=1`)).json();
    await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-synced-through"))).toBeGreaterThanOrEqual(latest.highWatermark);
    expect(subagentRequests).toHaveLength(0);
    await expect(page.locator("#events .event.assistant").filter({ hasText: "Final child reply" })).toHaveCount(0);
    await expect(page.locator('.event[data-speaker="subagent"]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await row.click();
    const panel = page.locator("#session-tools-panel");
    await expect(panel).toBeVisible();
    await expect(panel.locator(".subagent-detail-title h3")).toHaveText("API reviewer");
    const stream = panel.locator(".subagent-events");
    await expect(stream.locator(".event.assistant .markdown strong").last()).toHaveText("Final child reply");
    await expect(stream.locator(".event.assistant .markdown code").last()).toHaveText("inline_code");
    await expect(stream.locator(".tool-call .tool-name")).toHaveText(["view", "grep", "glob"]);
    expect(subagentRequests.length).toBeGreaterThanOrEqual(1);
    // Consecutive tool calls pack inline horizontally just like the main conversation.
    const packedInline = await stream.locator(".virtual-inline .tool-call").evaluateAll((elements) => {
      const grep = elements.find((el) => el.dataset.toolCallId === "child-grep")?.getBoundingClientRect();
      const glob = elements.find((el) => el.dataset.toolCallId === "child-glob")?.getBoundingClientRect();
      return Boolean(grep && glob && Math.abs(grep.top - glob.top) <= 2 && glob.left > grep.left);
    });
    expect(packedInline).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`subagent-detail-${width}.png`), animations: "disabled" });

    // Live child messages stream while the detail panel is open.
    await control(request, "events", { type: "assistant.message", prefix: "Live streamed while open", data: {
      agentId: "review-worker", agentName: "general-purpose", agentDisplayName: "API reviewer",
    } });
    await expect(stream.locator(".event.assistant .markdown").last()).toContainText("Live streamed while open");

    // Closing back to the Agents list stops background subagent detail fetches.
    await page.getByRole("button", { name: "Back to all agents", exact: true }).click();
    const countAfterClose = subagentRequests.length;
    await control(request, "events", { type: "assistant.message", prefix: "Emitted after close", data: {
      agentId: "review-worker", agentName: "general-purpose", agentDisplayName: "API reviewer",
    } });
    const afterClose = await (await page.request.get(`/api/sessions/${encodeURIComponent(PAYMENTS)}/events?tail=true&compact=true&limit=1`)).json();
    await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-synced-through"))).toBeGreaterThanOrEqual(afterClose.highWatermark);
    expect(subagentRequests).toHaveLength(countAfterClose);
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
  await expect(page.locator(".overview-marker")).toHaveCount(1);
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
    const row = task.locator(".subagent-row-button");
    await expect(row.locator(".subagent-name")).toHaveText("Independent reviewer");
    await expect(row.locator(".subagent-progress")).toHaveText("Standalone observed subagent");
    await row.hover();
    await expect(page.locator("#tool-preview")).toHaveCount(0);
    await row.click();
    const panel = page.locator("#session-tools-panel");
    await expect(panel.locator(".subagent-detail-title h3")).toHaveText("Independent reviewer");
    await panel.getByRole("button", { name: "Subagent details", exact: true }).click();
    const popover = page.locator(".subagent-details-popover");
    await expect(popover.locator(".subagent-detail-desc")).toContainText("Standalone observed subagent");
    await expect(popover.locator(".subagent-launch-button")).toHaveCount(0);
    expect(detailRequests).toHaveLength(0);
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(panel.locator(".agent-list-row").filter({ hasText: "Independent reviewer" })).toHaveCount(1);
    await expect(panel.locator(".agent-list-row").filter({ hasText: "API reviewer" })).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
  });
}

test("a reused subagent row updates its metadata and newly associated launch without XSS", async ({ page, request }) => {
  const detailRequests = [];
  page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailRequests.push(request.url()); });
  await control(request, "events", { type: "subagent.started", data: {
    agentId: "late-worker", toolCallId: "late-launch", agentDisplayName: "Initial reviewer",
  } });
  await login(page);
  const task = page.locator('.subagent-task[data-agent-id="late-worker"]');
  const row = task.locator(".subagent-row-button");
  await row.evaluate((element) => { element.dataset.preserved = "true"; });
  await row.click();
  const panel = page.locator("#session-tools-panel");
  await panel.getByRole("button", { name: "Subagent details", exact: true }).click();
  await expect(page.locator(".subagent-details-popover .subagent-launch-button")).toHaveCount(0);
  await control(request, "events", { type: "tool.execution_start", data: {
    toolCallId: "late-launch", toolName: "task", arguments: "Launch the late reviewer", detailsCaptured: true,
  } });
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "late-launch", success: true, output: "The late reviewer is running", detailsCaptured: true,
  } });
  await control(request, "events", { type: "subagent.selected", data: {
    agentId: "late-worker", agentDisplayName: "Database <reviewer>", agentDescription: "Review <b>query safety</b>",
  } });
  await expect(row.locator(".subagent-name")).toHaveText("Database <reviewer>");
  await expect(row).toHaveAttribute("data-preserved", "true");
  await expect(row.locator("reviewer")).toHaveCount(0);
  expect(detailRequests).toHaveLength(0);
  await expect(panel.locator(".subagent-detail-title h3")).toHaveText("Database <reviewer>");
  const popover = page.locator(".subagent-details-popover");
  await expect(popover.locator(".subagent-detail-desc")).toContainText("Review <b>query safety</b>");
  await expect(popover.locator(".subagent-detail-desc b")).toHaveCount(0);
  await expect(popover.locator(".subagent-meta-status")).toHaveText("Working");
  await popover.locator(".subagent-launch-button").click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("The late reviewer is running");
  expect(detailRequests).toHaveLength(1);
});

test("focusing working subagents does not create tooltips or detail reads", async ({ page }) => {
  const detailRequests = [];
  page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailRequests.push(request.url()); });
  await login(page);
  const row = page.locator(".subagent-task .subagent-row-button");
  await page.keyboard.press("Tab");
  await row.focus();
  await expect(page.locator("#tool-preview")).toHaveCount(0);
  expect(await row.getAttribute("aria-describedby")).toBeNull();
  expect(detailRequests).toHaveLength(0);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#tool-preview")).toHaveCount(0);
});

for (const { state, progress, expectedElapsed, type, data } of [
  { state: "Failed", progress: "failed", expectedElapsed: "4s", type: "subagent.failed", data: { durationMs: 4321, error: "Child review failed" } },
  { state: "Cancelled", progress: "pending", expectedElapsed: "0s", type: "subagent.completed", data: { durationMs: 0, cancelled: true } },
  { state: "Completed", progress: "completed", expectedElapsed: null, type: "subagent.completed", data: {} },
]) {
  test(`${state.toLowerCase()} subagents update without hover overlays or detail reads`, async ({ page, request }) => {
    const detailRequests = [];
    page.on("request", (request) => { if (request.url().includes("/tool-calls/")) detailRequests.push(request.url()); });
    await login(page);
    const task = page.locator(".subagent-task");
    const row = task.locator(".subagent-row-button");
    await row.hover();
    await expect(page.locator("#tool-preview")).toHaveCount(0);
    await control(request, "events", { type, data: { agentId: "review-worker", toolCallId: "launch-review", ...data } });
    await expect(task).toHaveAttribute("data-agent-status", state);
    await expect(task).toHaveAttribute("data-progress", progress);
    await expect(row.locator(".subagent-name")).toHaveText("API reviewer");
    if (expectedElapsed) await expect(row.locator(".subagent-elapsed")).toHaveText(expectedElapsed);
    await expect(page.locator("#tool-preview")).toHaveCount(0);
    expect(detailRequests).toHaveLength(0);
  });
}

test("multiple subagent rows stack cleanly as single lines without overflow", async ({ page, request }) => {
  for (let index = 1; index <= 12; index++) {
    await control(request, "events", { type: "subagent.started", data: { agentId: `review-${index}`, agentDisplayName: `Reviewer ${index}`, agentDescription: `Inspect task ${index}` } });
  }
  await login(page);
  await expect(page.locator(".subagent-task")).toHaveCount(13);
  await page.evaluate(async () => { await document.fonts.ready; });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const rowMetrics = await page.locator(".subagent-task .subagent-row-button").evaluateAll((buttons) => {
      const tops = new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().top)));
      const singleLine = buttons.every((button) => button.getBoundingClientRect().height <= 36);
      return { uniqueRows: tops.size, count: buttons.length, singleLine };
    });
    expect(rowMetrics.uniqueRows).toBe(rowMetrics.count);
    expect(rowMetrics.singleLine).toBe(true);
    expect(await page.locator("#events").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  }
});

test("mobile single-panel Agents view streams live activity and opens tool dialogs", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.locator(".subagent-row-button").first().click();
  const panel = page.locator("#session-tools-panel");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".subagent-detail-title h3")).toHaveText("API reviewer");

  // Live child activity continues updating while the mobile Agents panel covers the timeline.
  await control(request, "events", {
    type: "tool.execution_start",
    data: { agentId: "review-worker", parentToolCallId: "launch-review", toolCallId: "mobile-bash", toolName: "bash", status: "running" },
  });
  await control(request, "events", {
    type: "assistant.message",
    data: { agentId: "review-worker", parentToolCallId: "launch-review", content: "Streaming live on mobile." },
  });
  await expect(panel.locator(".subagent-events .tool-call .tool-name")).toHaveText(["view", "bash"]);
  await expect(panel.locator(".subagent-events .event.assistant .markdown").last()).toContainText("Streaming live on mobile.");

  // Launch call (via header details popover) and child tool buttons open #tool-dialog cleanly in single-panel mode.
  await panel.getByRole("button", { name: "Subagent details", exact: true }).click();
  await page.locator(".subagent-details-popover .subagent-launch-button").click();
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('#tool-dialog [data-tool-field="arguments"] pre')).toContainText("Review API changes");
  await page.keyboard.press("Escape");
  await expect(page.locator("#tool-dialog")).toBeHidden();

  await panel.locator(".subagent-events .tool-call .tool-badge").first().click();
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#tool-dialog")).toBeHidden();
});

test("running row stays accurate when activity changes while timeline is hidden", async ({ page, request }) => {
  await login(page);
  await expect(page.locator(".running-row")).toHaveCount(1);
  await expect(page.locator(".running-row")).not.toHaveAttribute("aria-live", "polite");
  await expect(page.locator(".running-elapsed")).toHaveAttribute("role", "timer");
  await expect(page.locator(".running-elapsed")).toHaveAttribute("aria-live", "off");

  // Transition running -> idle while on another page, then return.
  await page.locator("#machines-tab").click();
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await page.locator("#sessions-tab").click();
  await expect(page.locator(".running-row")).toHaveCount(0);
  await expect(page.locator(".running-row-host")).toHaveCount(0);

  // Transition idle -> running while on another page, then return.
  await page.locator("#machines-tab").click();
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
  await page.locator("#sessions-tab").click();
  await expect(page.locator(".running-row")).toHaveCount(1);
  await expect(page.locator(".running-elapsed")).toHaveText(ELAPSED_RE);
});

