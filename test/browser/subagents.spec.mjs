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

for (const width of [1440, 390]) test(`subagent links reopen the selected conversation at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const session = page.url();
  const log = page.getByRole("log", { name: "Subagent conversation" });
  await page.locator(".subagent-row-button").first().click();
  await expect(log).toContainText("Inspect the database adapter.");
  await expect(page).toHaveURL(/\/s\/[\w-]{8}\/a\/[\w-]{4}$/);
  const link = page.url();
  await page.goBack();
  await expect(page).toHaveURL(session);
  await expect(log).toBeHidden();
  await page.goForward();
  await expect(log).toContainText("Inspect the database adapter.");
  await page.reload();
  await expect(page).toHaveURL(link);
  await expect(log).toContainText("Inspect the database adapter.");
  await page.getByLabel("Back to all agents").click();
  await expect(page).toHaveURL(session);
});

test("scrolling up pages subagent history without moving the message being read", async ({ page, request }) => {
  await control(request, "events", { count: 240, prefix: "Child message", data: { agentId: "review-worker" } });
  const gate = Promise.withResolvers();
  const cursors = [];
  await page.route("**/events?before=*agentId=review-worker*", async route => {
    cursors.push(Number(new URL(route.request().url()).searchParams.get("before")));
    if (cursors.length === 1) await gate.promise;
    await route.continue();
  });
  const stream = page.getByRole("log", { name: "Subagent conversation" });
  const moveUp = async () => {
    await stream.hover();
    await page.mouse.wheel(0, -100000);
  };
  try {
    await login(page);
    await page.locator(".subagent-row-button").first().click();
    await expect(stream).toContainText("Child message 239");
    await expect(page.getByRole("button", { name: "Load earlier messages" })).toHaveCount(0);
    expect(cursors).toEqual([]);
    await moveUp();
    await expect(stream).toHaveAttribute("aria-busy", "true");
    await expect(stream).toContainText("Child message 140");
    const line = stream.getByText("Child message 140", { exact: true });
    const top = await line.evaluate(el => el.getBoundingClientRect().top);
    const count = Number(await stream.getAttribute("data-total-items"));
    await moveUp();
    expect(cursors).toHaveLength(1);
    gate.resolve();
    await expect.poll(async () => Number(await stream.getAttribute("data-total-items"))).toBeGreaterThan(count);
    expect(Math.abs(await line.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThan(2);
    await moveUp();
    await expect.poll(() => cursors.length).toBe(2);
    expect(cursors[1]).toBeLessThan(cursors[0]);
    await expect(stream).toHaveAttribute("aria-busy", "false");
    await moveUp();
    await expect(stream).toContainText("Inspect the database adapter.");
    expect(cursors).toHaveLength(2);
  } finally { gate.resolve(); }
});

test("a short subagent tail fills automatically and retries the failed earlier page", async ({ page }) => {
  const cursors = [];
  await page.route("**/events?*agentId=review-worker*", async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("tail")) {
      url.searchParams.set("limit", "1");
      return route.continue({ url: url.href });
    }
    if (url.searchParams.has("before")) {
      cursors.push(url.searchParams.get("before"));
      if (cursors.length === 1) return route.fulfill({ status: 503, json: { code: "storage_unavailable" } });
    }
    await route.continue();
  });
  await login(page);
  await page.locator(".subagent-row-button").first().click();
  const panel = page.locator("#session-tools-panel");
  await expect(panel.getByRole("alert")).toBeVisible();
  expect(cursors).toHaveLength(1);
  await panel.getByRole("button", { name: "Retry" }).click();
  await expect(panel.getByRole("log")).toContainText("Inspect the database adapter.");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  expect(cursors).toEqual([cursors[0], cursors[0]]);
});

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
  // The root turn is idle; only the child still has live progress.
  await expect(page.locator("#events .running-row")).toHaveCount(0);
  await expect(row).toHaveCSS("font-size", "13px");
  await expect(row.locator(".subagent-progress")).toHaveCSS("font-size", "12px");
  await expect(row.locator(".subagent-elapsed")).toHaveCSS("font-size", "12px");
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
  await expect(row).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(row.locator(".subagent-name")).toHaveCSS("text-decoration-line", "underline");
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
  await expect(subagentStream.locator(".tool-call .tool-name")).toHaveText(["View file"]);
  await expect(subagentStream.locator(".event.assistant .markdown")).toContainText("Checking query behavior.");
  const subagentRunning = subagentStream.locator(".running-row");
  await expect(subagentRunning).toHaveCount(1);
  await expect(subagentRunning.locator(".running-elapsed")).toHaveText(ELAPSED_RE);
  await expect(subagentRunning.locator(".running-description")).toHaveCount(0);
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
  await expect(subagentRunning).not.toContainText("root_only_tool");
  await expect(subagentRunning.locator(".running-tokens")).toHaveCount(0);
  // Subagent's own active tool + token counts render in the exact same runner-marker format.
  await control(request, "events", { type: "tool.execution_start", data: {
    agentId: "review-worker", toolCallId: "child-bash-live", toolName: "bash",
    usageInputTokens: 3200, usageOutputTokens: 420, turnInputTokens: 3200, turnOutputTokens: 420, toolDescription: "Check database adapter",
  } });
  await expect(subagentStream.locator('[data-tool-call-id="child-bash-live"] .tool-name')).toHaveText("Check database adapter");
  await expect(subagentRunning).not.toContainText("Check database adapter");
  await expect(subagentRunning.locator(".running-tokens")).toHaveText("\u21913.2k \u2193420");
  await control(request, "events", { type: "tool.execution_complete", data: {
    agentId: "review-worker", toolCallId: "child-bash-live", toolName: "bash", success: true,
  } });
  await expect(subagentRunning).not.toContainText("2 tools");
  await expect(subagentRunning.locator(".running-tokens")).toHaveText("\u21913.2k \u2193420");
  expect(subagentHistoryRequests.length).toBeGreaterThanOrEqual(1);
  expect(subagentHistoryRequests[0]).toContain("agentId=review-worker");
  expect(detailRequests).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("subagent-panel-desktop.png"), animations: "disabled" });

  expect(subagentHistoryRequests.every(url => !new URL(url).searchParams.has("excludeTools"))).toBe(true);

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
    await stream.locator(".tool-toggle").click();
    await expect(stream.locator(".tool-call .tool-name")).toHaveText(["View file", "Search files", "Find files"]);
    expect(subagentRequests.length).toBeGreaterThanOrEqual(1);
    const alignedRows = await stream.locator(".tool-call").evaluateAll((elements) => {
      const grep = elements.find((el) => el.dataset.toolCallId === "child-grep")?.getBoundingClientRect();
      const glob = elements.find((el) => el.dataset.toolCallId === "child-glob")?.getBoundingClientRect();
      return Boolean(grep && glob && glob.top >= grep.bottom && glob.left === grep.left);
    });
    expect(alignedRows).toBe(true);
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
    await expect(panel.getByRole("button", { name: "Subagent details", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel.locator(".agent-list-row").filter({ hasText: "Independent reviewer" })).toHaveCount(1);
    await expect(panel.locator(".agent-list-row").filter({ hasText: "API reviewer" })).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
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

test("agent progress updates leave unchanged history controls untouched", async ({ page, request }) => {
  await login(page);
  const row = page.locator('.subagent-task[data-agent-id="review-worker"]');
  await expect(row).toHaveAttribute("data-progress", "running");
  const changes = await page.evaluateHandle(() => {
    const writes = [];
    const observer = new MutationObserver(records => {
      for (const record of records) writes.push(`${record.target.id || record.target.className}:${record.attributeName}`);
    });
    for (const element of document.querySelectorAll(".history-panel, #history-source-notice, #history-status-retry, #history-footer, #history-progress")) {
      observer.observe(element, { attributeFilter: ["hidden", "data-has-history"] });
    }
    return { observer, writes };
  });
  await control(request, "events", { type: "subagent.completed", data: { agentId: "review-worker", durationMs: 8500 } });
  await expect(row).toHaveAttribute("data-progress", "completed");
  expect(await changes.evaluate(({ observer, writes }) => { observer.disconnect(); return writes; })).toEqual([]);
  await changes.dispose();
});

test("multiple subagent rows stack cleanly as single lines without overflow", async ({ page, request }) => {
  for (let index = 1; index <= 12; index++) {
    await control(request, "events", { type: "subagent.started", data: { agentId: `review-${index}`, agentDisplayName: `Reviewer ${index}`, agentDescription: `Inspect task ${index}` } });
  }
  await control(request, "events", { type: "user.message", data: { content: "Check progress" } });
  await login(page);
  await expect(page.locator(".subagent-task")).toHaveCount(13);
  await expect(page.locator("#events .running-mark")).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await page.locator("#events").evaluate(root => {
      const rect = (row, selector) => row.querySelector(selector).getBoundingClientRect();
      const center = box => box.left + box.width / 2;
      const dot = center(rect(root, ".running-mark")), label = rect(root, ".running-elapsed").left;
      return [...root.querySelectorAll(".subagent-row-button")].map(row => {
        const name = rect(row, ".subagent-name"), progress = rect(row, ".subagent-progress"), elapsed = rect(row, ".subagent-elapsed");
        return { centerOffset: center(rect(row, ".subagent-icon svg")) - dot, labelOffset: name.left - label,
          gaps: [progress.left - name.right, elapsed.left - progress.right], box: row.getBoundingClientRect().toJSON() };
      });
    });
    for (const [i, row] of metrics.entries()) {
      expect(Math.abs(row.centerOffset)).toBeLessThan(0.1);
      expect(Math.abs(row.labelOffset)).toBeLessThan(0.1);
      expect(row.gaps).toEqual([6, 6]);
      expect(row.box.height).toBe(32);
      // The original task is separated from the batch by an assistant message.
      if (i > 1) expect(row.box.top - metrics[i - 1].box.bottom).toBeCloseTo(2, 1);
    }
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
  await expect(panel.locator(".subagent-events .tool-call .tool-name")).toHaveText(["View file", "Run shell command"]);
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
  await control(request, "events", { type: "user.message", data: { content: "Start another foreground turn" } });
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

