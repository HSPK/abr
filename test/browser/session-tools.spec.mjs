import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { refreshWorkspace } from "./panels.mjs";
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
  if (!await page.locator("#session-tools-panel").isVisible() && await page.locator("#session-tools-toggle").isVisible()) {
    await page.getByRole("button", { name: "Session tools", exact: true }).click();
    await expect(page.locator("#session-tools-panel")).toBeVisible();
  }
  await page.getByRole("button", { name: "Choose session panel", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  await expect(page.locator('[role="menu"][aria-label="Session panels"]')).toHaveCount(0);
}
test("session panels read on demand, separate agents and tasks, preserve drafts and resize conversation width", async ({ page, request }, info) => {
  await login(page, request);
  expect((await control(request, "commands")).inspectionReads).toHaveLength(0);
  await page.locator("#message").fill("Keep this draft");
  const initial = await page.locator(".history-panel").boundingBox();
  await open(page, "TODO");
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
  await open(page, "Tasks");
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
  await open(page, "Scheduled tasks");
  await expect(page.locator("#session-tools-panel")).toContainText("Schedule #3");
  await page.getByRole("button", { name: "Close session tools", exact: true }).click();
  await expect(page.locator("#session-tools-panel")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("Keep this draft");
  await page.getByRole("button", { name: "Session tools", exact: true }).click();
  await expect(page.locator("#session-tools-panel")).toHaveAccessibleName("Scheduled tasks");
  await page.getByRole("button", { name: "Session tools", exact: true }).click();
  await expect(page.locator("#session-tools-panel")).toHaveCount(0);
});

test("session tools cancel active resizing on close and single-panel transitions without losing the draft", async ({ page, request }, info) => {
  await login(page, request);
  await page.locator("#message").fill("Keep the draft while cancelling resize");
  await open(page, "TODO");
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
  await page.getByRole("button", { name: "Session tools", exact: true }).evaluate(element => element.click());
  await page.mouse.up();
  await expect(panel).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveClass(/pane-resizing/);
  await open(page, "TODO");
  await expect.poll(async () => (await panel.boundingBox()).width).toBe(initial.width);
  const reopened = await handle.boundingBox();
  await page.mouse.move(reopened.x + reopened.width / 2, reopened.y + reopened.height / 2);
  await page.mouse.down();
  await page.mouse.move(reopened.x - 70, reopened.y + reopened.height / 2);
  await expect.poll(async () => (await panel.boundingBox()).width).toBeGreaterThan(initial.width + 60);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.mouse.up();
  await expect(handle).toBeHidden();
  await expect(page.locator("html")).not.toHaveClass(/pane-resizing/);
  await page.screenshot({ path: info.outputPath("cancelled-tools-mobile.png"), animations: "disabled" });
  await open(page, "Messages");
  await expect(page.locator("#message")).toHaveValue("Keep the draft while cancelling resize");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await open(page, "TODO");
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
  await open(page, "TODO");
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
      page.locator("#session-panel .sidebar-toolbar").boundingBox(),
    ]);
    expect(Math.abs(toolsHeader.height - convHeader.height)).toBeLessThan(1);
    expect(Math.abs(toolsHeader.height - sidebarHeader.height)).toBeLessThan(1);
  }
  expect(await header.locator(".session-panel-choice > span").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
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
  const search = panel.getByRole("searchbox", { name: "Search TODO", exact: true });
  await expect(search).toBeFocused();
  await search.fill("Updating");
  await expect(panel.locator(".session-tool-row")).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("panel-search.png"), animations: "disabled" });
  await search.press("Escape");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".session-tool-row")).toHaveCount(6);
  await expect(header.getByRole("button", { name: "Search session tools", exact: true })).toBeFocused();
  await expect(search).toHaveCount(0);
  await open(page, "Scheduled tasks");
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

test("the session title highlight leaves room above and below without shrinking its menu trigger", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, request);
  const trigger = page.getByRole("button", { name: "Choose session panel" });
  for (const [id, next] of [["message-panel-choice", "TODO"], ["session-tools-choice", "Messages"]]) {
    await expect(trigger).toHaveAttribute("id", id);
    await trigger.hover();
    const sample = button => {
      const box = button.getBoundingClientRect(), header = button.closest(".conversation-heading, .session-tools-heading").getBoundingClientRect();
      const surface = getComputedStyle(button, "::before");
      return { button: getComputedStyle(button).backgroundColor, highlight: surface.backgroundColor, hitHeight: box.height,
        top: box.top + parseFloat(surface.top) - header.top, bottom: header.bottom - box.bottom + parseFloat(surface.bottom) };
    };
    const hover = await trigger.evaluate(sample);
    expect(hover.hitHeight).toBeGreaterThanOrEqual(44);
    expect(hover.top).toBeGreaterThanOrEqual(7);
    expect(hover.bottom).toBeGreaterThanOrEqual(7);
    expect(hover.button).toBe("rgba(0, 0, 0, 0)");
    expect(hover.highlight).not.toBe(hover.button);
    await trigger.click({ position: { x: 8, y: 2 } });
    const menu = page.getByRole("menu", { name: "Choose session panel" });
    await expect(menu).toBeVisible();
    await menu.hover();
    expect(await trigger.evaluate(sample)).toEqual(hover);
    if (next === "TODO") await page.screenshot({ path: info.outputPath("session-title-menu.png"), animations: "disabled" });
    await menu.getByRole("menuitem", { name: next, exact: true }).click();
  }
});

for (const width of [390, 320]) test(`tools share the message panel and keep the composer usable at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#message").fill("Keep my shared-panel draft");
  await page.locator("#input-mode").click();
  const history = await page.locator(".history-panel").boundingBox(), composer = await page.locator("#message-form").boundingBox();
  await expect(page.locator("#session-tools-toggle")).toBeHidden();
  await expect(page.getByRole("button", { name: "Choose session panel", exact: true })).toBeInViewport();
  await open(page, "Agents");
  await expect(page.locator("#session-tools-panel")).toContainText("Reviewer payments");
  expect(await page.locator("#session-tools-panel").boundingBox()).toEqual(history);
  expect(await page.locator("#message-form").boundingBox()).toEqual(composer);
  await expect(page.locator(".history-panel")).toBeHidden();
  await expect(page.locator("#session-tools-choice")).toBeFocused();
  await expect(page.getByRole("button", { name: "Close session tools", exact: true })).toBeHidden();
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

test("mobile panel switches retain the reading anchor and pause hidden history requests", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, request, { smoothHistory: 100 });
  await expect(page.locator("#events")).toContainText("Response 0099");
  const events = page.locator("#events");
  await events.evaluate(element => { window.__sharedEvents = element; element.scrollTop -= 350; });
  const anchor = await events.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll(".event[data-entry-key]")].find(node => node.getBoundingClientRect().bottom > top + 20);
    return { key: row.dataset.entryKey, offset: row.getBoundingClientRect().top - top };
  });
  await open(page, "TODO");
  await expect(page.locator("#session-tools-panel")).toContainText("Review payments");
  const historyRequests = [];
  page.on("request", request => { if (/\/(?:bootstrap|sync|events|user-messages|user-overview)(?:\/|$)/.test(new URL(request.url()).pathname)) historyRequests.push(request.url()); });
  await page.locator("#sessions-tab").click();
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/sessions" && response.ok());
  await refreshWorkspace(page);
  await refreshed;
  await page.locator("#sessions-tab").click();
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
  await open(page, "TODO");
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
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.sessionPanel)).toBe("skills");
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

test("task panel tabs and files views reuse the shared machine-list loading animation", async ({ page, request }) => {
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
  const expectSharedSkeleton = async (locator, expectSidebarCenter = true) => {
    await expect(locator).toBeVisible();
    await expect(locator).toHaveText("");
    const geometry = await locator.evaluate((element, sidebar) => {
      const shape = getComputedStyle(element, "::before");
      const base = { animation: shape.animationName, height: shape.height, pointerEvents: getComputedStyle(element).pointerEvents };
      if (!sidebar) return base;
      const parent = element.closest(".inventory-sidebar").getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      const headerHeight = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--panel-header-height")) || 48;
      return { ...base, x: bounds.x + bounds.width / 2 - parent.x - parent.width / 2,
        y: bounds.y + bounds.height / 2 - parent.y - (parent.height + headerHeight) / 2 };
    }, expectSidebarCenter);
    expect(geometry).toMatchObject({ animation: "history-placeholder", height: "44px", pointerEvents: "none" });
    if (expectSidebarCenter) {
      expect(Math.abs(geometry.x)).toBeLessThan(2);
      expect(Math.abs(geometry.y)).toBeLessThan(2);
    }
  };

  try {
    for (const tab of ["TODO", "Scheduled tasks", "Tasks", "MCP", "LSP", "Skills"]) {
      holdInspect();
      await open(page, tab);
      await expect(panel).toHaveAttribute("aria-busy", "true");
      const loading = panel.locator(".list-loading[role='status']");
      await expectSharedSkeleton(loading, true);
      releaseInspect();
      await expect(panel).toHaveAttribute("aria-busy", "false");
      await expect(loading).toHaveCount(0);
    }

    await open(page, "Agents");
    holdInspect();
    await panel.getByRole("button", { name: "Refresh session tools", exact: true }).click();
    await expect(panel).toHaveAttribute("aria-busy", "true");
    await expectSharedSkeleton(panel.locator(".list-loading[role='status']"), true);
    releaseInspect();
    await expect(panel).toHaveAttribute("aria-busy", "false");
    await expect(panel.locator(".list-loading[role='status']")).toHaveCount(0);
  } finally {
    releaseInspect();
  }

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
    holdWorkspace("git-status");
    await open(page, "Files");
    const changesLoading = panel.locator(".session-files-list .list-loading[role='status']");
    await expectSharedSkeleton(changesLoading, false);
    releaseWorkspace();
    await expect(changesLoading).toHaveCount(0);

    await panel.getByRole("button", { name: "Repository", exact: true }).click();
    holdWorkspace("directory");
    await panel.getByRole("button", { name: "Session working folder", exact: true }).click();
    const treeLoading = panel.locator(".file-tree-host .list-loading[role='status']");
    await expect(panel.getByRole("tree")).toHaveAttribute("aria-busy", "true");
    await expect(treeLoading).toHaveCount(0);
    releaseWorkspace();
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
  await open(page, "TODO");
  await expectCentered(panel, "No todo reported");
});

test("session files repository preserves expanded folders across refresh and page reload", async ({ page, request }) => {
  await page.clock.install();
  await login(page, request);
  const info = await (await request.post(`/api/machines/${MACHINE}/workspace`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { operation: "info" },
  })).json();
  await control(request, "session", { id: PAYMENTS, patch: { cwd: info.root } });
  await expect(page.getByRole("button", { name: info.root.split("/").at(-1), exact: true })).toBeVisible();
  await open(page, "Files");
  const panel = page.locator("#session-tools-panel");
  await panel.getByRole("button", { name: "Repository", exact: true }).click();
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
  const { root } = await (await request.post(`/api/machines/${MACHINE}/workspace`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { operation: "info" },
  })).json();
  for (const id of [PAYMENTS, DOCS]) await control(request, "session", { id, patch: { cwd: root } });
  await expect(page.getByRole("button", { name: root.split("/").at(-1), exact: true })).toBeVisible();
  await expandSessionProjects(page);
  const reads = [];
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path.endsWith("/workspace")) reads.push(req.postDataJSON().operation);
    if (path === "/file-preview-surface") reads.push(path);
  });
  await open(page, "Files");
  const panel = page.locator("#session-tools-panel"), src = panel.getByRole("treeitem", { name: "src", exact: true });
  await panel.getByRole("button", { name: "Repository", exact: true }).click();
  await src.click();
  await panel.getByRole("treeitem", { name: "note.txt", exact: true }).click();
  const source = panel.getByRole("textbox", { name: "File source" });
  await expect(source).toContainText("Nested file preview");
  reads.length = 0;
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await panel.getByRole("button", { name: "Repository", exact: true }).click();
  await expect(src).toHaveAttribute("aria-expanded", "false");
  await expect(panel.getByRole("tab", { name: "note.txt" })).toHaveCount(0);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(src).toHaveAttribute("aria-expanded", "true");
  await expect(source).toContainText("Nested file preview");
  expect(reads).toEqual([]);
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
    await panel.getByRole("button", { name: "Repository", exact: true }).click();
    await panel.getByRole("treeitem", { name: /payments\.txt/ }).click();
    await expect(source).toContainText("original text");
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await expect(panel.getByRole("button", { name: /docs\.txt/ })).toBeVisible();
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
