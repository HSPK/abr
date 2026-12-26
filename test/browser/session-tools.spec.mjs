import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request, options = {}) {
  await control(request, "reset", options);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toBeEditable();
}
async function open(page, name) {
  await page.getByRole("button", { name: "Choose session panel", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  await expect(page.locator('[role="menu"][aria-label="Session panels"]')).toHaveCount(0);
}
async function useWorkspace(page, request, sessions = [PAYMENTS]) {
  const { root } = await (await request.post(`/api/machines/${MACHINE}/workspace`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { operation: "info" },
  })).json();
  for (const id of sessions) await control(request, "session", { id, patch: { cwd: root } });
  await expect(page.locator("#session-list").getByRole("button", { name: root.split("/").at(-1), exact: true })).toBeVisible();
}
for (const width of [1440, 390]) test(`30 live agents update in place without loading child histories at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 780 });
  const reads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/events") && (url.searchParams.has("agentId") || url.searchParams.has("parentToolCallId"))) reads.push(url);
  });
  await login(page, request);
  const composer = page.locator("#message");
  const draft = "Keep this draft while agents update";
  await composer.fill(draft);
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "tasks", total: 0, truncated: false, rows: [] } });
  const agents = Array.from({ length: 30 }, (_, i) => ({ agentId: `worker-${i}`, agentDisplayName: `Worker ${i}` }));
  const send = (data, description) => control(request, "events", {
    type: "subagent.started", timestamp: "2026-01-02T12:00:00Z", data: { ...data, agentDescription: description },
  });
  await Promise.all(agents.map(data => send(data, "Starting")));
  await open(page, "Agents");
  const list = page.locator(".agents-list");
  const rows = list.locator(".agent-list-row");
  await expect(rows).toHaveCount(30);
  const titles = rows.locator(".agent-list-title");
  const activities = rows.locator(".agent-list-activity");
  const originalNames = await titles.allTextContents();
  expect([...originalNames].sort()).toEqual(agents.map(agent => agent.agentDisplayName).sort());
  const selected = rows.nth(15);
  await selected.focus();
  const metrics = await list.evaluateHandle(el => {
    const original = [...el.querySelectorAll(".agent-list-row")];
    const result = { inserted: 0, removed: 0 };
    const observer = new MutationObserver(records => {
      for (const record of records) {
        result.inserted += record.addedNodes.length;
        result.removed += record.removedNodes.length;
      }
    });
    observer.observe(el, { childList: true });
    return { original, observer, result };
  });
  await Promise.all(agents.map(data => send(data, "Reviewing files")));
  await expect(activities).toHaveText(originalNames.map(() => "Reviewing files"));
  await expect(titles).toHaveText(originalNames);
  await expect(composer).toHaveValue(draft);
  await send(agents[5], "Checking results");
  await expect(activities).toHaveText(originalNames.map(name =>
    name === agents[5].agentDisplayName ? "Checking results" : "Reviewing files"));
  await expect(titles).toHaveText(originalNames);
  await expect(composer).toHaveValue(draft);
  const changes = await metrics.evaluate(({ original, observer, result }) => {
    observer.disconnect();
    return { ...result, retained: original.filter(el => el.isConnected).length };
  });
  await metrics.dispose();
  await info.attach("agent-list-changes", { body: JSON.stringify(changes), contentType: "application/json" });
  expect(changes).toEqual({ inserted: 0, removed: 0, retained: 30 });
  await expect(selected).toBeFocused();
  expect(reads).toHaveLength(0);
  const clocks = await rows.locator(".agent-list-elapsed").evaluateAll(async times => {
    const before = times.map(el => el.textContent);
    await new Promise(resolve => setTimeout(resolve, 1200));
    return times.filter((el, i) => el.textContent !== before[i]).length;
  });
  expect(clocks).toBeGreaterThan(0);
  expect(clocks).toBeLessThan(30);

  const worker = { agentId: "resuming", agentDisplayName: "Resuming worker" };
  const activity = rows.filter({ hasText: worker.agentDisplayName }).locator(".agent-list-activity");
  await send(worker);
  await expect(activity).toBeVisible();
  const text = await activity.evaluateHandle(el => el.firstChild);
  await control(request, "events", { type: "subagent.completed", data: worker });
  await expect(activity).toBeHidden();
  await send(worker, "Back to work");
  await expect(activity).toHaveText("Back to work");
  expect(await activity.evaluate((el, original) => el.firstChild === original, text)).toBe(true);
  await text.dispose();
});

for (const width of [1440, 390]) test(`returning from agent details preserves the selected row at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 760 });
  await login(page, request);
  const rows = Array.from({ length: 48 }, (_, i) => ({
    id: `agent-${i}`, type: "agent", displayName: `Reviewer ${i}`, status: "completed", description: "Review recorded metadata.",
  }));
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "tasks", total: rows.length, truncated: false, rows } });
  await open(page, "Agents");
  const list = page.locator(".agents-list");
  await expect(list.locator(".agent-list-row")).toHaveCount(rows.length);
  await expect(page.locator(".session-tools-list .session-tool-row")).toHaveCount(0);
  const row = list.locator(".agent-list-row").last();
  await row.scrollIntoViewIfNeeded();
  const top = await list.evaluate(el => el.scrollTop);
  expect(top).toBeGreaterThan(0);
  for (const method of ["keyboard", "click"]) {
    if (method === "keyboard") await row.press("Enter");
    else await row.click();
    const back = page.getByRole("button", { name: "Back to all agents" });
    await expect(back).toBeFocused();
    if (method === "keyboard") await page.keyboard.press("Escape");
    else await back.click();
    await expect(row).toBeFocused();
    expect(await list.evaluate(el => el.scrollTop)).toBe(top);
  }
  const original = await list.evaluateHandle(el => [...el.querySelectorAll(".agent-list-row")]);
  const promoted = await original.evaluate(nodes => nodes.at(-1).querySelector(".agent-list-title").textContent);
  rows.find(item => item.displayName === promoted).status = "running";
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "tasks", total: rows.length, truncated: false, rows } });
  await page.getByRole("button", { name: "Refresh session tools", exact: true }).evaluate(button => button.click());
  await expect(list.locator(".agent-list-title").first()).toHaveText(promoted);
  await expect(list.locator(".agent-list-row").first()).toBeFocused();
  expect(await original.evaluate(nodes => nodes.every(node => node.isConnected))).toBe(true);
  await original.dispose();
});

test("session panels read on demand, separate agents and tasks, preserve drafts and resize conversation width", async ({ page, request }, info) => {
  await login(page, request);
  expect((await control(request, "commands")).inspectionReads).toHaveLength(0);
  await page.locator("#message").fill("Keep this draft");
  const initial = await page.locator(".history-panel").boundingBox();
  await open(page, "Plan");
  await expect(page.locator("#session-tools-panel")).toContainText("Review payments");
  const panel = await page.locator("#session-tools-panel").boundingBox();
  const chat = await page.locator(".history-panel").boundingBox();
  expect(chat.width).toBeLessThan(initial.width);
  expect(panel.x).toBeGreaterThanOrEqual(chat.x + chat.width);
  await page.getByRole("separator", { name: "Resize session tools" }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => (await page.locator("#session-tools-panel").boundingBox()).width).toBeGreaterThan(panel.width);
  const grip = await page.getByRole("separator", { name: "Resize session tools" }).boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x - 60, grip.y + grip.height / 2);
  await page.mouse.up();
  await expect.poll(async () => (await page.locator("#session-tools-panel").boundingBox()).width).toBeGreaterThan(panel.width + 50);
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  await page.screenshot({ path: info.outputPath("todo-panel-desktop.png"), animations: "disabled" });
  await open(page, "Background");
  await expect(page.locator("#session-tools-panel")).toContainText("Build frontend");
  await expect(page.locator("#session-tools-panel .session-tool-row .todo-status-icon")).toHaveCount(2);
  await expect(page.locator("#session-tools-panel .session-tool-row .session-tool-dot")).toHaveCount(0);
  await open(page, "Agents");
  await expect(page.locator("#session-tools-panel")).toContainText("Reviewer payments");
  await expect(page.locator("#session-tools-panel")).not.toContainText("Build frontend");
  await page.locator("#session-tools-panel .agent-list-row").first().click();
  await expect(page.locator("#session-tools-panel .subagent-detail")).toBeVisible();
  await expect(page.locator("#session-tools-panel .subagent-detail-title h3")).toHaveText("Reviewer payments");
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "tasks", total: 1, truncated: false,
    rows: [{ id: "agent-1", type: "agent", displayName: "Reviewer payments", status: "completed", description: "Review recorded metadata." }] } });
  await page.getByRole("button", { name: "Refresh session tools", exact: true }).click();
  await expect(page.locator("#session-tools-panel .subagent-detail")).toBeVisible();
  await expect(page.locator("#session-tools-panel .subagent-detail .subagent-header-icon")).toHaveAttribute("data-progress", "completed");
  await expect(page.locator("#session-tools-panel .subagent-detail .subagent-header-icon")).toHaveAccessibleName("Completed");
  await page.locator("#session-tools-panel").getByRole("button", { name: "Subagent details", exact: true }).click();
  await expect(page.locator(".subagent-details-popover .subagent-meta-status")).toHaveText("Completed");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Back to all agents", exact: true }).click();
  await expect(page.locator("#session-tools-panel .agent-list-row")).toHaveCount(1);
  await open(page, "Scheduled");
  await expect(page.locator("#session-tools-panel")).toContainText("Schedule #3");
  await page.getByRole("button", { name: "Close session tools", exact: true }).click();
  await expect(page.locator("#session-tools-panel")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  await expect(page.locator("#message-panel-choice")).toBeFocused();
});

for (const width of [1440, 390]) test(`Background reads shell details only while expanded at ${width}px`, async ({ page, request, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width, height: 840 });
  await login(page, request);
  const startedAt = "2026-11-08T01:00:00Z";
  const shell = { id: "shell-1", type: "shell", status: "running", description: "Build frontend", startedAt };
  const update = rows => control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "tasks", rows, total: rows.length, truncated: false } });
  await update([shell, { id: "agent", type: "agent", status: "running", displayName: "Review" }]);
  await open(page, "Background");
  const panel = page.locator("#session-tools-panel");
  const summary = panel.locator("summary").filter({ hasText: "Build frontend" });
  const reads = async () => (await control(request, "commands")).inspectionReads.filter(read => read.shell);
  await panel.locator("summary").filter({ hasText: "Review" }).click();
  expect(await reads()).toHaveLength(0);
  await summary.click();
  await expect(panel).toContainText("Basic checks passed");
  expect((await reads())[0].shell).toEqual({ id: shell.id, startedAt });
  await panel.getByRole("button", { name: "Copy command" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("npm run build");
  await update([{ ...shell, status: "completed", completedAt: "2026-11-08T01:00:12Z" }]);
  await panel.getByRole("button", { name: "Refresh session tools" }).click();
  await expect(panel).toContainText("Duration: 12.0 s");
  await expect(panel).toContainText("Basic checks passed");
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("background-details.png") });
  await summary.click();
  await expect(panel).not.toContainText("npm run build");
  const count = (await reads()).length;
  await panel.getByRole("button", { name: "Refresh session tools" }).click();
  await expect(panel).toHaveAttribute("aria-busy", "false");
  expect(await reads()).toHaveLength(count);
});

test("session tools cancel active resizing on close and single-panel transitions without losing the draft", async ({ page, request }, info) => {
  await login(page, request);
  await page.locator("#message").fill("Keep the draft while cancelling resize");
  await open(page, "Plan");
  const panel = page.locator("#session-tools-panel"), handle = page.getByRole("separator", { name: "Resize session tools" });
  const initial = await panel.boundingBox(), grip = await handle.boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x - 60, grip.y + grip.height / 2);
  await expect.poll(async () => (await panel.boundingBox()).width).toBeGreaterThan(initial.width + 50);
  await handle.evaluate(element => {
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) element.dispatchEvent(new PointerEvent(type, { pointerId: 99, bubbles: true }));
  });
  expect(await handle.evaluate(element => element.hasPointerCapture(1))).toBe(true);
  await expect(page.locator("html")).toHaveClass(/pane-resizing/);
  await expect(handle).toBeFocused();
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(panel).toBeVisible();
  await expect.poll(async () => (await panel.boundingBox()).width).toBe(initial.width);
  await expect(page.locator("html")).not.toHaveClass(/pane-resizing/);
  await page.screenshot({ path: info.outputPath("cancelled-tools-desktop.png"), animations: "disabled" });
  const start = await handle.boundingBox();
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x - 70, start.y + start.height / 2);
  await expect.poll(async () => (await panel.boundingBox()).width).toBeGreaterThan(initial.width + 60);
  await page.getByRole("button", { name: "Close session tools", exact: true }).evaluate(element => element.click());
  await page.mouse.up();
  await expect(panel).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveClass(/pane-resizing/);
  await open(page, "Plan");
  await expect.poll(async () => (await panel.boundingBox()).width).toBe(initial.width);
  const reopened = await handle.boundingBox();
  await page.mouse.move(reopened.x + reopened.width / 2, reopened.y + reopened.height / 2);
  await page.mouse.down();
  await page.mouse.move(reopened.x - 70, reopened.y + reopened.height / 2);
  await expect.poll(async () => (await panel.boundingBox()).width).toBeGreaterThan(initial.width + 60);
  await page.setViewportSize({ width: 780, height: 390 });
  await page.mouse.up();
  await expect(handle).toBeHidden();
  await expect(page.locator("html")).not.toHaveClass(/pane-resizing/);
  await page.screenshot({ path: info.outputPath("cancelled-tools-mobile.png"), animations: "disabled" });
  await open(page, "Messages");
  await expect(page.locator("#message")).toHaveValue("Keep the draft while cancelling resize");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await open(page, "Plan");
  await expect.poll(async () => (await panel.boundingBox()).width).toBe(initial.width);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390, 320]) test(`panel header search and TODO dependency graph stay compact at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "todos", total: 6, truncated: true, rows: [
    { id: "audit", title: "Auditing advanced topic feasibility", status: "done", description: "Check all constraints first." },
    { id: "research", title: "Researching new theme precedents", status: "done", dependsOn: ["audit"] },
    { id: "eval", title: "Evaluating feasible complex themes", status: "done", dependsOn: ["audit"] },
    { id: "update", title: "Updating the persistent idea library", status: "in_progress", dependsOn: ["research", "eval"] },
    { id: "blocked", title: "Blocked work", status: "blocked" },
    { id: "next", title: "Next work", status: "pending", dependsOn: ["blocked"] },
  ] } });
  await page.getByRole("button", { name: "Choose session panel" }).click();
  const longest = page.getByRole("menuitem", { name: "Background", exact: true });
  await expect(longest).toBeInViewport({ ratio: 1 });
  const extraWidth = await longest.evaluate(item => {
    const text = document.createRange();
    text.selectNodeContents(item.lastChild);
    return item.getBoundingClientRect().right - text.getBoundingClientRect().right - parseFloat(getComputedStyle(item).paddingRight);
  });
  expect(Math.abs(extraWidth)).toBeLessThan(1);
  await page.getByRole("menuitem", { name: "Plan", exact: true }).click();
  const panel = page.locator("#session-tools-panel"), header = panel.locator("header");
  await expect(panel.locator(".session-tool-row")).toHaveCount(6);
  await expect(panel.locator(".todo-parallel-card")).toHaveCount(1);
  await expect(panel.locator(".todo-parallel-card .session-tool-row")).toHaveCount(2);
  await expect(panel.locator(".todo-branch-elbow")).toHaveCount(1);
  await expect(panel).not.toContainText("shortened");
  if (width === 1440) {
    const [toolsHeader, convHeader, sidebarHeader] = await Promise.all([
      header.boundingBox(),
      page.locator(".conversation-heading").boundingBox(),
      page.locator("#session-panel .sidebar-brand").boundingBox(),
    ]);
    expect(Math.abs(toolsHeader.height - convHeader.height)).toBeLessThan(1);
    expect(Math.abs(toolsHeader.height - sidebarHeader.height)).toBeLessThan(1);
  }
  expect(await header.getByRole("heading", { name: "Plan", exact: true }).evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(panel.locator("#session-tools-search")).toHaveCount(0);
  for (const name of ["Search session tools", "Refresh session tools", ...(width === 1440 ? ["Close session tools"] : [])]) {
    await expect(header.getByRole("button", { name, exact: true })).toBeVisible();
    await expect(header.getByRole("button", { name, exact: true })).toBeInViewport();
  }
  await expect(panel.locator(".session-tool-label > span")).toHaveCount(0);
  await expect(panel.locator('.todo-status-icon[data-progress="completed"]')).toHaveCount(3);
  await expect(panel.locator('.todo-status-icon[data-progress="running"]')).toHaveCount(1);
  await expect(panel.locator('.todo-status-icon[data-progress="failed"]')).toHaveCount(1);
  await expect(panel.locator('.todo-status-icon[data-progress="pending"]')).toHaveCount(1);
  await panel.locator('.todo-item-expandable summary').first().click();
  await expect(panel.locator('.todo-item-description').first()).toContainText("Check all constraints first.");
  await panel.locator('.todo-item-expandable summary').first().click();
  await page.screenshot({ path: info.outputPath("compact-todo-panel.png"), animations: "disabled" });
  await header.getByRole("button", { name: "Search session tools", exact: true }).click();
  const search = panel.getByRole("searchbox", { name: "Search Plan", exact: true });
  await expect(search).toBeFocused();
  await search.fill("Updating");
  await expect(panel.locator(".session-tool-row")).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("panel-search.png"), animations: "disabled" });
  await search.press("Escape");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".session-tool-row")).toHaveCount(6);
  await expect(header.getByRole("button", { name: "Search session tools", exact: true })).toBeFocused();
  await expect(search).toHaveCount(0);
  await open(page, "Scheduled");
  if (width === 1440) {
    await page.getByRole("separator", { name: "Resize session tools" }).focus();
    await page.keyboard.press("Home");
  }
  for (const button of await header.getByRole("button").all()) await expect(button).toBeInViewport();
  expect(await header.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return [...element.querySelectorAll("button:not([hidden])")].every(button => {
      const rect = button.getBoundingClientRect();
      return rect.left >= bounds.left && rect.right <= bounds.right;
    });
  })).toBe(true);
  expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test("desktop split panes scroll the full conversation title independently of header actions", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1140, height: 780 });
  await login(page, request);
  const title = "Review the deployment checklist and verify every step of the payments migration before scheduling the rollout";
  await control(request, "session", { id: PAYMENTS, patch: { title } });
  const heading = page.locator(".conversation-heading");
  const input = heading.getByLabel("Session name");
  await expect(input).toHaveValue(title);
  await open(page, "Plan");
  await expect(page.locator("#session-tools-panel")).toBeVisible();
  const trail = heading.locator(".conversation-trail");
  await expect(trail).toHaveCSS("scrollbar-width", "none");
  expect(await input.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const actions = heading.getByLabel("Session actions");
  const before = await actions.boundingBox();
  await trail.hover();
  await page.mouse.wheel(0, 1000);
  await expect.poll(() => trail.evaluate(el => el.scrollLeft)).toBeGreaterThan(80);
  expect(await actions.boundingBox()).toEqual(before);
  await expect(heading.locator(".project-crumb")).not.toBeInViewport();
  await page.screenshot({ path: info.outputPath("desktop-split-header.png"), fullPage: true, animations: "disabled" });
  await trail.click();
  await expect(input).toBeFocused();
  await input.press("Home");
  await expect.poll(async () => (await input.boundingBox()).x).toBeGreaterThanOrEqual((await trail.boundingBox()).x);
  await input.press("Escape");
  await page.mouse.wheel(-1000, 0);
  await expect.poll(() => trail.evaluate(el => el.scrollLeft)).toBe(0);
  await expect(heading.locator(".project-crumb")).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "Close session tools" }).click();
  await expect(heading.getByLabel("Choose session panel")).toBeInViewport({ ratio: 1 });
});

test("the desktop title opens a panel directly and leaves one panel picker", async ({ page, request }, info) => {
  await login(page, request);
  await page.locator("#message").fill("Keep this draft");
  const picker = page.getByRole("button", { name: "Choose session panel", exact: true });
  await expect(picker).toHaveAttribute("id", "message-panel-choice");
  const title = await page.locator(".conversation-heading input").boundingBox();
  expect((await picker.boundingBox()).x - title.x - title.width).toBeCloseTo(4, 1);
  await page.screenshot({ path: info.outputPath("desktop-header.png") });
  await picker.press("Enter");
  await page.getByRole("menuitem", { name: "Plan", exact: true }).press("Enter");
  await expect(page.locator("#session-tools-panel")).toContainText("Review payments");
  await expect(picker).toHaveAttribute("id", "session-tools-choice");
  await expect(picker).toBeFocused();
  await page.getByRole("button", { name: "Close session tools" }).click();
  await expect(picker).toHaveAttribute("id", "message-panel-choice");
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
});

test("the session title highlight leaves room above and below without shrinking its menu trigger", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, request);
  const trigger = page.getByRole("button", { name: "Choose session panel" });
  for (const [id, next] of [["message-panel-choice", "Plan"], ["session-tools-choice", "Messages"]]) {
    await expect(trigger).toHaveAttribute("id", id);
    await trigger.hover();
    const sample = button => {
      const box = button.getBoundingClientRect(), header = button.closest(".conversation-heading, .session-tools-heading").getBoundingClientRect();
      const surface = getComputedStyle(button, "::before");
      return { button: getComputedStyle(button).backgroundColor, highlight: surface.backgroundColor, hitHeight: box.height, width: surface.width, height: surface.height,
        top: box.top + parseFloat(surface.top) - header.top, bottom: header.bottom - box.bottom + parseFloat(surface.bottom) };
    };
    const hover = await trigger.evaluate(sample);
    expect(hover.hitHeight).toBeGreaterThanOrEqual(44);
    expect(hover.top).toBeGreaterThanOrEqual(7);
    expect(hover.bottom).toBeGreaterThanOrEqual(7);
    expect(hover.button).toBe("rgba(0, 0, 0, 0)");
    expect(hover.highlight).not.toBe(hover.button);
    expect(hover.width).toBe(hover.height);
    await trigger.click({ position: { x: 8, y: 2 } });
    const menu = page.getByRole("menu", { name: "Choose session panel" });
    await expect(menu).toBeVisible();
    await menu.hover();
    expect(await trigger.evaluate(sample)).toEqual(hover);
    if (next === "Plan") await page.screenshot({ path: info.outputPath("session-title-menu.png"), animations: "disabled" });
    await menu.getByRole("menuitem", { name: next, exact: true }).click();
  }
});

for (const width of [390, 320, 1024]) test(`portrait tools stack above live messages and keep the composer usable at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: width === 1024 ? 1366 : 900 });
  await login(page, request);
  await page.locator("#message").fill("Keep my shared-panel draft");
  await page.locator("#input-mode").click();
  const history = await page.locator(".history-panel").boundingBox(), composer = await page.locator("#message-form").boundingBox();
  await expect(page.getByRole("button", { name: "Choose session panel", exact: true })).toBeInViewport();
  await open(page, "Agents");
  await expect(page.locator("#session-tools-panel")).toContainText("Reviewer payments");
  const tools = await page.locator("#session-tools-panel").boundingBox();
  const messages = await page.locator(".history-panel").boundingBox();
  expect(tools.y).toBe(history.y);
  expect(tools.width).toBe(history.width);
  expect(tools.y + tools.height).toBeCloseTo(messages.y, 0);
  expect(messages.height).toBeGreaterThan(150);
  expect(messages.y + messages.height).toBeCloseTo(composer.y, 0);
  expect(await page.locator("#message-form").boundingBox()).toEqual(composer);
  await expect(page.locator("#session-tools-choice")).toBeFocused();
  await expect(page.getByRole("button", { name: "Close session tools", exact: true })).toBeVisible();
  await control(request, "events", { prefix: "Portrait live update" });
  await expect(page.locator("#events").getByText("Portrait live update 0")).toBeInViewport();
  await expect(page.locator(".session-tools-backdrop")).toHaveCount(0);
  await expect(page.locator("#message")).toBeEditable();
  await expect(page.locator("#message")).toHaveValue("Keep my shared-panel draft");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  expect(await page.locator("#conversation-column").evaluate(element => element.inert)).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("agents-mobile.png"), animations: "disabled" });
  await open(page, "Messages");
  await expect(page.locator("#session-tools-panel")).toHaveCount(0);
  await expect(page.locator("#message-panel-choice")).toBeFocused();
  expect(await page.locator(".history-panel").boundingBox()).toEqual(history);
  await expect(page.locator("#message")).toHaveValue("Keep my shared-panel draft");
  await page.locator("#model-settings").click();
  await page.locator("#usage-toggle").click();
  await expect(page.getByRole("region", { name: "Quota usage", exact: true })).toContainText("25 / 100");
  await expect(page.locator(".quota-usage")).not.toContainText("Monthly");
  await expect(page.locator(".quota-usage")).not.toContainText("Work quota");
  await expect(page.locator(".quota-usage [role=meter]")).toHaveCount(1);
  await expect(page.locator("#composer-details")).toBeInViewport();
  await page.screenshot({ path: info.outputPath("quota-mobile.png"), animations: "disabled" });
});

test.describe("portrait divider", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("touch resizing preserves the draft, reading anchor and independent landscape width", async ({ page, request }, info) => {
    await login(page, request, { smoothHistory: 100 });
    const events = page.locator("#events"), panel = page.locator("#session-tools-panel");
    const grip = page.getByRole("separator", { name: "Resize session tools" });
    await expect(events).toContainText("Response 0099");
    await page.locator("#message").fill("Portrait draft");
    await events.evaluate(el => { el.scrollTop -= 1200; });
    await expect(page.locator(".scroll-to-bottom")).toBeVisible();
    const anchor = await events.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      const row = [...el.querySelectorAll(".event[data-entry-key]")].find(node => node.getBoundingClientRect().bottom > top + 20);
      return { key: row.dataset.entryKey, offset: row.getBoundingClientRect().top - top };
    });
    await open(page, "Plan");
    await expect(grip).toHaveAttribute("aria-orientation", "horizontal");
    const height = async () => (await panel.boundingBox()).height;
    const initial = await height(), box = await grip.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    expect(y).toBeCloseTo((await panel.boundingBox()).y + initial, 0);
    const cdp = await page.context().newCDPSession(page);
    try {
      for (const [type, dy] of [["touchStart", 0], ["touchMove", 32], ["touchMove", 64], ["touchEnd", 64]]) {
        await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y: y + dy }] });
      }
    } finally { await cdp.detach(); }
    await expect.poll(height).toBeCloseTo(initial + 64, 0);
    await expect.poll(() => events.evaluate((el, saved) => {
      const row = [...el.querySelectorAll(".event[data-entry-key]")].find(node => node.dataset.entryKey === saved.key);
      return row ? Math.abs(row.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset) : Infinity;
    }, anchor)).toBeLessThan(2);
    await page.screenshot({ path: info.outputPath("portrait-split.png"), fullPage: true });
    await grip.press("End");
    await expect(events).toBeInViewport();
    await grip.press("Home");
    await expect(panel.locator(".session-tools-heading")).toBeInViewport();
    await grip.press("Enter");
    await expect.poll(height).toBe(initial);
    await grip.press("Shift+ArrowDown");
    await expect.poll(height).toBe(initial + 50);
    await open(page, "Files");
    await expect.poll(height).toBe(initial + 50);
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(grip).toHaveAttribute("aria-orientation", "vertical");
    await grip.press("Home");
    await expect(grip).toHaveAttribute("aria-valuenow", "220");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(height).toBe(initial + 50);
    await page.reload();
    await expect(grip).toHaveAttribute("aria-orientation", "horizontal");
    await expect.poll(height).toBe(initial + 50);
    await page.getByLabel("Close session tools").tap();
    await expect(panel).toBeHidden();
    await expect(page.locator("#message")).toHaveValue("Portrait draft");
  });
});

test("compact landscape panel switches retain the reading anchor and pause hidden history requests", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 780, height: 390 });
  await login(page, request, { smoothHistory: 100 });
  await expect(page.locator("#events")).toContainText("Response 0099");
  const events = page.locator("#events");
  await events.evaluate(element => { window.__sharedEvents = element; element.scrollTop -= 350; });
  const anchor = await events.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll(".event[data-entry-key]")].find(node => node.getBoundingClientRect().bottom > top + 20);
    return { key: row.dataset.entryKey, offset: row.getBoundingClientRect().top - top };
  });
  await open(page, "Plan");
  await expect(page.locator("#session-tools-panel")).toContainText("Review payments");
  const historyRequests = [];
  page.on("request", request => { if (/\/(?:bootstrap|sync|events|user-messages|user-overview)(?:\/|$)/.test(new URL(request.url()).pathname)) historyRequests.push(request.url()); });
  await page.locator("#session-tools-nav-toggle").click();
  await control(request, "session", { id: PAYMENTS, patch: { title: "Updated payments" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveText("Updated payments");
  await page.locator("#session-pin").click();
  expect(historyRequests).toEqual([]);
  await open(page, "Messages");
  await expect.poll(() => events.evaluate((element, saved) => {
    const row = [...element.querySelectorAll(".event[data-entry-key]")].find(node => node.dataset.entryKey === saved.key);
    return row ? Math.abs(row.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.offset) : Infinity;
  }, anchor)).toBeLessThan(2);
  expect(await events.evaluate(element => window.__sharedEvents === element)).toBe(true);
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("shared-panel-restored-history.png"), animations: "disabled" });
});

test("session tools restore only the matching session while fresh data is in flight", async ({ page, request }) => {
  await login(page, request);
  await open(page, "Plan");
  const panel = page.locator("#session-tools-panel");
  await expect(panel).toContainText("Review payments");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(panel).toContainText("Review docs");
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "todos", total: 1, truncated: false,
    rows: [{ id: "review", title: "Updated review", status: "done" }] } });
  const held = Promise.withResolvers();
  await page.route("**/inspect?**", async route => { await held.promise; await route.continue(); });
  try {
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(panel).toContainText("Review payments");
    await expect(panel).not.toContainText("Review docs");
    await expect(panel.locator(".list-loading")).toHaveCount(0);
  } finally { held.resolve(); }
  await expect(panel).toContainText("Updated review");
});

test("a new generation never displays the previous binding's cached TODOs", async ({ page, request }) => {
  await login(page, request);
  await open(page, "Plan");
  const panel = page.locator("#session-tools-panel");
  await expect(panel).toContainText("Review payments");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(panel).toContainText("Review docs");
  await control(request, "session", { id: PAYMENTS, patch: { generation: "next-generation" } });
  const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  await expect(card).toHaveAttribute("data-generation", "next-generation");
  const held = Promise.withResolvers();
  await page.route("**/inspect?**", async route => { await held.promise; await route.continue(); });
  try {
    const pending = page.waitForRequest(/inspect\?generation=next-generation&kind=todos/);
    await card.click();
    await pending;
    await expect(panel).not.toContainText("Review payments");
    await expect(panel).not.toContainText("Review docs");
  } finally { held.resolve(); }
});

test("late session data cannot replace a newly selected binding", async ({ page, request }) => {
  await login(page, request);
  let release, blocked = false;
  await page.route("**/inspect?**", async route => {
    const url = new URL(route.request().url());
    if (!url.pathname.includes(encodeURIComponent(PAYMENTS)) || url.searchParams.get("kind") !== "todos") return route.continue();
    const reply = await route.fetch();
    blocked = true;
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response: reply });
  });
  await open(page, "Plan");
  await expect.poll(() => blocked).toBe(true);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#session-tools-panel")).toContainText("Review docs");
  release();
  await expect(page.locator("#session-tools-panel")).not.toContainText("Review payments");
});

for (const width of [1440, 390, 320]) test(`environment panels are read-only, searchable and scoped at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#message").fill("Keep my environment-panel draft");
  expect((await control(request, "commands")).inspectionReads).toHaveLength(0);
  await open(page, "MCP");
  const panel = page.locator("#session-tools-panel");
  await expect(panel).toContainText("GitHub");
  await expect(panel.locator(".session-tool-row")).toHaveCount(2);
  await expect(panel.locator(".session-tool-dot").first()).toHaveAccessibleName("connected");
  await panel.getByRole("button", { name: "Search session tools", exact: true }).click();
  await panel.getByRole("searchbox", { name: "Search MCP", exact: true }).fill("optional");
  await expect(panel.locator(".session-tool-row")).toHaveCount(1);
  await expect(panel.locator(".session-tool-dot")).toHaveAccessibleName("disabled");
  await panel.getByRole("searchbox").press("Escape");
  await panel.locator("summary").first().click();
  await expect(panel).toContainText("Tools: Loaded");
  await page.screenshot({ path: info.outputPath("mcp-panel.png"), animations: "disabled" });
  await open(page, "LSP");
  await expect(panel).toContainText("TypeScript");
  await expect(panel.locator("#session-tools-search")).toHaveCount(0);
  await panel.locator("summary").click();
  await expect(panel).toContainText(".ts, .tsx");
  await expect(panel).toContainText("does not start or probe");
  await open(page, "Skills");
  await expect(panel).toContainText("review-code");
  await panel.locator("summary").click();
  await expect(panel).toContainText("Review code in payments.");
  await page.screenshot({ path: info.outputPath("skills-panel.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Choose session panel", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Memory", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  expect((await control(request, "commands")).inspectionReads.some(read => read.kind === "memory")).toBe(false);
  if (width === 1440) await panel.getByRole("button", { name: "Close session tools", exact: true }).click();
  else await open(page, "Messages");
  await expect(page.locator("#message")).toHaveValue("Keep my environment-panel draft");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("environment refresh preserves expanded rows and the selected panel survives reload", async ({ page, request }) => {
  await login(page, request);
  await open(page, "Skills");
  const panel = page.locator("#session-tools-panel");
  await panel.locator("summary").click();
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "skills", total: 1, truncated: false, rows: [
    { id: "review", name: "review-code", enabled: false, source: "project", description: "Updated skill description" },
  ] } });
  await panel.getByRole("button", { name: "Refresh session tools", exact: true }).click();
  await expect(panel.locator("details")).toHaveAttribute("open", "");
  await expect(panel.locator(".session-tool-dot")).toHaveAccessibleName("disabled");
  await expect(panel).toContainText("Updated skill description");
  await expect.poll(() => page.evaluate(id => JSON.parse(localStorage.getItem("abr.reading-state.v1"))
    ?.sessionPanelStates?.find(([key]) => key === id)?.[1].panel, PAYMENTS)).toBe("skills");
  await page.reload();
  await expect(panel).toHaveAccessibleName("Skills");
  await expect(panel).toContainText("review-code");
});

test("unsupported environment capabilities are unavailable rather than an empty success", async ({ page, request }) => {
  await login(page, request);
  await open(page, "MCP");
  const { sessions } = await control(request, "commands");
  const session = sessions.find(item => item.id === PAYMENTS);
  await control(request, "session", { id: PAYMENTS, patch: { capabilities: { ...session.capabilities, inspection: ["todos"] } } });
  const panel = page.locator("#session-tools-panel");
  await expect(panel).toContainText("This session does not expose this panel");
  await expect(panel).not.toContainText("No mcp reported");
  await expect(panel.getByRole("button", { name: "Refresh session tools", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Choose session panel", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "MCP", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("task panel tabs and files show delayed progress without covering content", async ({ page, request }) => {
  await login(page, request);
  const panel = page.locator("#session-tools-panel");
  let releaseInspect = () => {};
  let inspectHeld = null;
  await page.route("**/inspect?**", async route => {
    const response = await route.fetch();
    if (inspectHeld) await inspectHeld;
    await route.fulfill({ response });
  });

  const holdInspect = () => {
    inspectHeld = new Promise(resolve => { releaseInspect = () => { inspectHeld = null; resolve(); }; });
  };
  const expectProgress = async (locator, sidebar = true) => {
    await expect(locator).toBeVisible();
    await expect(locator).toHaveText("");
    const geometry = await locator.evaluate((element, sidebar) => {
      const shape = getComputedStyle(element, "::before");
      const base = { delay: shape.animationDelay, height: element.offsetHeight, pointerEvents: getComputedStyle(element).pointerEvents };
      if (!sidebar) return base;
      const parent = element.closest(".inventory-sidebar").getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      const headerHeight = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--panel-header-height")) || 48;
      return { ...base, x: bounds.x + bounds.width / 2 - parent.x - parent.width / 2,
        y: bounds.y - parent.y - headerHeight };
    }, sidebar);
    expect(geometry).toMatchObject({ delay: "0.25s", height: 2, pointerEvents: "none" });
    if (sidebar) {
      expect(Math.abs(geometry.x)).toBeLessThan(2);
      expect(Math.abs(geometry.y)).toBeLessThan(2);
    }
  };

  try {
    for (const tab of ["Plan", "Scheduled", "Background", "MCP", "LSP", "Skills"]) {
      holdInspect();
      await open(page, tab);
      await expect(panel).toHaveAttribute("aria-busy", "true");
      const loading = panel.locator(".list-loading[role='status']");
      await expectProgress(loading);
      releaseInspect();
      await expect(panel).toHaveAttribute("aria-busy", "false");
      await expect(loading).toHaveCount(0);
    }

    await open(page, "Agents");
    holdInspect();
    await panel.getByRole("button", { name: "Refresh session tools", exact: true }).click();
    await expect(panel).toHaveAttribute("aria-busy", "true");
    await expectProgress(panel.locator(".list-loading[role='status']"));
    releaseInspect();
    await expect(panel).toHaveAttribute("aria-busy", "false");
    await expect(panel.locator(".list-loading[role='status']")).toHaveCount(0);
  } finally {
    releaseInspect();
  }

  await useWorkspace(page, request);
  let releaseWorkspace = () => {};
  let holdOp = "";
  let workspaceHeld = null;
  await page.route("**/workspace", async route => {
    const body = route.request().postDataJSON();
    const response = await route.fetch();
    if (body?.operation === holdOp && workspaceHeld) await workspaceHeld;
    await route.fulfill({ response });
  });
  const holdWorkspace = op => {
    holdOp = op;
    workspaceHeld = new Promise(resolve => { releaseWorkspace = () => { holdOp = ""; workspaceHeld = null; resolve(); }; });
  };

  try {
    holdWorkspace("directory");
    await open(page, "Files");
    const treeLoading = panel.locator(".file-tree-host .list-loading[role='status']");
    await expectProgress(treeLoading, false);
    releaseWorkspace();
    await expect(treeLoading).toHaveCount(0);

    const folder = panel.getByRole("treeitem", { name: "src", exact: true });
    await expect(folder).toBeVisible();
    holdWorkspace("directory");
    await panel.getByRole("button", { name: "Session working folder", exact: true }).click();
    await expect(panel.getByRole("tree")).toHaveAttribute("aria-busy", "true");
    await expect(folder).toBeVisible();
    await expect(treeLoading).toHaveCount(0);
    releaseWorkspace();
    await expect(panel.getByRole("tree")).toHaveAttribute("aria-busy", "false");
    await expect(treeLoading).toHaveCount(0);
  } finally {
    releaseWorkspace();
  }
});

test("empty list panels share the centered EmptyState layout", async ({ page, request }) => {
  await login(page, request);
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "mcp", total: 0, truncated: false, rows: [] } });
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "todos", total: 0, truncated: false, rows: [] } });
  const panel = page.locator("#session-tools-panel");
  const expectCentered = async (container, text) => {
    const empty = container.locator(".empty-state");
    await expect(empty).toBeVisible();
    await expect(empty).toHaveText(text);
    const offset = await empty.evaluate((element, hostSelector) => {
      const host = element.closest(hostSelector);
      const hostRect = host.getBoundingClientRect();
      const label = (element.querySelector(".empty-state-message") ?? element).getBoundingClientRect();
      return {
        x: Math.abs((label.left + label.right) / 2 - (hostRect.left + host.clientWidth / 2)),
        y: Math.abs((label.top + label.bottom) / 2 - (hostRect.top + host.clientHeight / 2)),
      };
    }, ".session-tools-list");
    expect(offset.x).toBeLessThan(3);
    expect(offset.y).toBeLessThan(3);
  };

  await open(page, "MCP");
  await expectCentered(panel, "No mcp reported");
  await open(page, "Plan");
  await expectCentered(panel, "No plan reported");
});

test("session files repository preserves expanded folders across refresh and page reload", async ({ page, request }) => {
  await page.clock.install();
  await login(page, request);
  await useWorkspace(page, request);
  await open(page, "Files");
  const panel = page.locator("#session-tools-panel");
  const srcFolder = panel.getByRole("treeitem", { name: "src", exact: true });
  await expect(srcFolder).toHaveAttribute("aria-expanded", "false");
  await srcFolder.click();
  await expect(srcFolder).toHaveAttribute("aria-expanded", "true");
  const nestedFolder = panel.getByRole("treeitem", { name: "nested", exact: true });
  await expect(nestedFolder).toBeVisible();
  await nestedFolder.click();
  await expect(panel.getByRole("treeitem", { name: "deeper", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Refresh files", exact: true })).toHaveCount(0);
  const refreshed = page.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname.endsWith("/workspace") && ["directory", "file-stat"].includes(response.request().postDataJSON().operation));
  await page.clock.fastForward(60100);
  await refreshed;
  await expect(srcFolder).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("treeitem", { name: "deeper", exact: true })).toBeVisible();
  await page.reload();
  await expect(panel.getByRole("treeitem", { name: "src", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("treeitem", { name: "nested", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("treeitem", { name: "deeper", exact: true })).toBeVisible();
  await panel.getByRole("treeitem", { name: "src", exact: true }).click();
  await expect(panel.getByRole("treeitem", { name: "src", exact: true })).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(panel.getByRole("treeitem", { name: "src", exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(panel.getByRole("treeitem", { name: "nested", exact: true })).toHaveCount(0);
});

test("switching sessions in one folder reuses file reads but keeps tabs and expansion per session", async ({ page, request }) => {
  await login(page, request);
  await useWorkspace(page, request, [PAYMENTS, DOCS]);
  await expandSessionProjects(page);
  const reads = [];
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path.endsWith("/workspace")) reads.push(req.postDataJSON().operation);
    if (path === "/file-preview-surface") reads.push(path);
  });
  await open(page, "Files");
  const panel = page.locator("#session-tools-panel"), src = panel.getByRole("treeitem", { name: "src", exact: true });
  await src.click();
  await panel.getByRole("treeitem", { name: "note.txt", exact: true }).click();
  const source = panel.getByRole("textbox", { name: "File source" });
  await expect(source).toContainText("Nested file preview");
  const grid = page.locator(".operation-grid");
  await panel.getByRole("group", { name: "Session panel header" }).press("ArrowLeft");
  await page.getByRole("separator", { name: "Resize session tools" }).press("ArrowRight");
  const width = (await panel.boundingBox()).width;
  reads.length = 0;
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(panel).toBeHidden();
  await open(page, "Files");
  await expect(grid).toHaveAttribute("data-panel-side", "right");
  expect((await panel.boundingBox()).width).toBeLessThan(width);
  await expect(src).toHaveAttribute("aria-expanded", "false");
  await expect(panel.getByRole("tab", { name: "note.txt" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Close session tools" }).click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(grid).toHaveAttribute("data-panel-side", "left");
  expect((await panel.boundingBox()).width).toBe(width);
  await expect(src).toHaveAttribute("aria-expanded", "true");
  await expect(source).toContainText("Nested file preview");
  expect(reads).toEqual([]);
  await page.reload();
  await expect(source).toContainText("Nested file preview");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(panel).toBeHidden();
});

test("stale session files stay visible during revalidation without showing another folder's data", async ({ page, request }) => {
  await page.clock.install();
  await login(page, request);
  const payments = "/workspace/services/payments-api", docs = "/workspace/docs";
  let release, revalidating = false, checked = false;
  const hold = new Promise(resolve => { release = resolve; });
  const reads = [];
  await page.route("**/workspace", async route => {
    const q = route.request().postDataJSON();
    const root = q.path?.startsWith(payments) ? payments : docs;
    const name = root === payments ? "payments.txt" : "docs.txt", path = `${root}/${name}`;
    if (q.operation === "git-status") return route.fulfill({ json: { operation: "git-status", root, branch: "main", entries: [
      { path, status: "?", staged: false, unstaged: true, untracked: true, conflicted: false },
    ] } });
    if (q.operation === "directory") {
      if (revalidating && root === payments) reads.push("directory");
      return route.fulfill({ json: { operation: "directory", path: root, root, parent: "/workspace", revision: "tree", signature: "dir-v1",
        sort: "name", order: "asc", total: 1, offset: 0, nextOffset: null, entries: [{ path, name, kind: "file", size: 12, modified: null }] } });
    }
    if (q.operation === "file-stat") {
      if (revalidating && root === payments) { if (!q.directory) checked = true; await hold; }
      return route.fulfill({ json: { operation: "file-stat", path: q.path, revision: q.directory ? "dir-v1" : "file-v2" } });
    }
    if (["file-document", "file"].includes(q.operation)) {
      if (revalidating && root === payments) reads.push("file");
      return route.fulfill({ json: { operation: q.operation, path, size: 12, truncated: false, binary: false,
        content: revalidating ? "updated text" : "original text", ...(q.operation === "file-document" ? { revision: revalidating ? "file-v2" : "file-v1" } : {}) } });
    }
    return route.continue();
  });
  try {
    await open(page, "Files");
    const panel = page.locator("#session-tools-panel"), source = panel.getByRole("textbox", { name: "File source" });
    await panel.getByRole("treeitem", { name: /payments\.txt/ }).click();
    await expect(source).toContainText("original text");
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await expect(panel).toBeHidden();
    await open(page, "Files");
    await expect(panel.getByRole("treeitem", { name: /docs\.txt/ })).toBeVisible();
    await expect(panel.getByText("payments.txt", { exact: true })).toHaveCount(0);
    await page.clock.fastForward(60100);
    revalidating = true;
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect.poll(() => checked).toBe(true);
    await expect(source).toContainText("original text");
    await expect(panel.getByRole("treeitem", { name: /payments\.txt/ })).toBeVisible();
    await expect(panel.locator(".list-loading, .file-document-progress")).toHaveCount(0);
    const editor = await source.elementHandle();
    release();
    await expect(source).toContainText("updated text");
    expect(await editor.evaluate(el => el.isConnected)).toBe(true);
    expect(reads).toEqual(["file"]);
  } finally { release(); }
});
