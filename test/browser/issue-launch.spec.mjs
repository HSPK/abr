import { test, expect } from "@playwright/test";
import { CONTROL_URL, DOCS, MACHINE, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";
import { openSidebar, openWorkspaceControls } from "./panels.mjs";

const headers = { authorization: `Bearer ${TEST_TOKEN}` };
const cwd = "/workspace/services/payments-api";
const url = `/api/project?${new URLSearchParams({ machineId: MACHINE, cwd })}`;
const title = "Retry declined payments";
const description = "Cover declined cards.\nKeep successful payments unchanged.";
const issue = { id: 1, title, description, priority: "High", status: "Todo", labels: ["api"],
  sessionIds: [], relations: [], activity: [] };
const project = async request => (await request.get(url, { headers })).json();
const sessionId = launch => `${MACHINE}:extension:${launch.id}`;
const submit = page => page.getByRole("button", { name: "Create session", exact: true });

async function start(page, request, { receipt, rejectFirst, assign, dispatch } = {}) {
  expect((await request.post(`${CONTROL_URL}/reset`, { headers, data: {} })).ok()).toBe(true);
  const data = { ...await project(request), plan: { nextIssue: 2, issues: [issue], milestones: [], updates: [], resources: [] } };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const starts = [];
  await page.route("**/api/machines/*/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "session-open") return route.continue();
    expect(route.request().url()).toContain(`/machines/${MACHINE}/`);
    expect(query.cwd).toBe(cwd);
    expect(query.names).toEqual({ project: "payments-api", title: `PAYMENTS-1 ${title}` });
    expect(JSON.stringify(query)).not.toContain(description);
    starts.push(query);
    if (rejectFirst && starts.length === 1) return route.fulfill({ status: 400, json: { error: "Rejected" } });
    await receipt;
    return route.fulfill({ json: { operation: query.operation, id: query.id, nativeSessionId: query.id,
      cwd, launcher: query.launcher, attach: "tmux attach-session" } });
  });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await openSidebar(page);
  const group = page.locator(`#session-list [data-project="${cwd}"]`);
  const toggle = group.locator(".project-toggle");
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  await group.locator(`[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep my other draft");
  await openSidebar(page);
  await group.locator(".project-open").click();
  await page.getByRole("tab", { name: "Issues" }).click();
  await page.getByRole("button", { name: `Open issue ${title}`, exact: true }).click();
  if (assign) {
    await openAssignmentRow(page);
    await page.getByRole("option", { name: /Payments API/ }).click();
    return starts;
  }
  await page.getByRole("button", { name: "Start session", exact: true }).click();
  await expect(submit(page)).toBeEnabled();
  await expect(page.locator("#new-session-machine")).toBeDisabled();
  await expect(page.locator("#new-session-directory")).toBeDisabled();
  await expect(page.locator("#new-session-directory")).toHaveValue(cwd);
  expect(starts).toHaveLength(0);
  if (dispatch) await page.getByRole("button", { name: "Create & dispatch" }).click();
  else await submit(page).click();
  await expect.poll(() => starts.length).toBe(1);
  return starts;
}

const commands = async request => (await (await request.post(`${CONTROL_URL}/commands`, { headers })).json()).commands;

async function openAssignmentRow(page) {
  const assign = page.getByRole("combobox", { name: "Assign session" });
  const start = page.getByRole("button", { name: "Start session", exact: true });
  await expect(assign).toBeVisible();
  const box = await assign.locator("..").boundingBox();
  const plus = await start.boundingBox();
  expect(plus.x - box.x - box.width).toBeCloseTo(6, 0);
  await expect(assign).toHaveCSS("cursor", "default");
  await expect(start).toHaveCSS("cursor", "default");
  await assign.click();
  const option = page.getByRole("option", { name: "Payments API", exact: true });
  await expect(option).toHaveText("Payments API");
  await expect(option).toHaveCSS("cursor", "default");
  await expect(option.locator(".session-indicator + span")).toHaveCSS("white-space", "nowrap");
  expect(await start.boundingBox()).toEqual(plus);
}

test("assigning opens a floating agent without sending the issue or replacing either draft", async ({ page, request }, info) => {
  await start(page, request, { assign: true });
  await expect(page.locator("#sessions-page")).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Send|Retry) issue$/ })).toHaveCount(0);
  await expect(page).toHaveURL(/\/p\/[^/]+\/i\/1$/);
  await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  expect((await project(request)).plan.issues[0].sessionIds).toEqual([PAYMENTS]);
  expect(await commands(request)).toEqual([]);
  const editor = page.locator("#issue-title");
  const comment = page.locator("#issue-comment");
  await comment.fill("Unfinished edit");
  const pill = page.locator(".issue-session-pill");
  await expect(pill.locator(".session-indicator + span")).toHaveText("Payments API");
  await expect(pill).toHaveAttribute("aria-expanded", "true");
  await pill.click();
  await expect(page.locator("#sessions-page")).toBeHidden();
  await expect(comment).toHaveValue("Unfinished edit");
  await expect(page.getByRole("button", { name: "Start session" })).toBeHidden();
  await expect(pill).toHaveAttribute("aria-expanded", "false");
  const title = await editor.boundingBox();
  expect((await pill.boundingBox()).x).toBeGreaterThan(title.x + title.width);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: info.outputPath("issue-session-pill.png"), animations: "disabled" });
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("button", { name: "Open session Payments API" }).click();
  const window = page.locator("#sessions-page");
  const floating = await window.boundingBox();
  const workspace = await page.locator("#workspace-pages").boundingBox();
  expect(await editor.boundingBox()).toEqual(title);
  expect(floating.x).toBeGreaterThanOrEqual(title.x + title.width);
  expect(floating.x + floating.width).toBeLessThan(workspace.x + workspace.width);
  expect(floating.y).toBeGreaterThan(title.y + title.height);
  expect(floating.width).toBeLessThan(workspace.width / 2);
  const header = window.locator(".conversation-heading");
  const crumb = header.getByRole("button", { name: "PAYMENTS-1", exact: true });
  await expect(header.locator(".project-crumb")).toHaveCount(0);
  await window.getByLabel("Maximize session window").click();
  await expect(editor).toBeHidden();
  expect(await window.boundingBox()).toEqual(workspace);
  await expect(header.getByRole("button", { name: "payments-api", exact: true })).toBeVisible();
  await expect(crumb).toBeVisible();
  await expect(header.locator("h1")).toHaveAccessibleName("Payments API");
  await expect(header.locator(".session-indicator")).toBeVisible();
  await page.screenshot({ path: info.outputPath("issue-agent-expanded.png"), animations: "disabled" });
  await crumb.click();
  await expect(page.locator("#issue-detail")).toBeFocused();
  await expect(page).toHaveURL(/\/i\/1$/);
  await expect(comment).toHaveValue("Unfinished edit");
  await expect(crumb).toHaveCount(0);
  expect(await window.boundingBox()).toEqual(floating);
  await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  await window.getByLabel("Maximize session window").click();
  await page.keyboard.press("Escape");
  await expect(editor).toBeVisible();
  expect(await window.boundingBox()).toEqual(floating);
  await page.keyboard.press("Escape");
  await expect(window).toBeHidden();
  await expect(pill).toBeFocused();
  await expect(comment).toHaveValue("Unfinished edit");
  await pill.click();
  await comment.fill("");
  await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  expect(await commands(request)).toEqual([]);
  await page.locator("#message").fill("Follow-up");
  await page.locator("#message").press("Enter");
  await expect.poll(() => commands(request)).toMatchObject([
    { sessionId: PAYMENTS, generation: "generation-1", text: "Follow-up" },
  ]);
  await page.screenshot({ path: info.outputPath("issue-agent.png"), animations: "disabled" });
});

test("project and issue navigation restore the window until explicitly closed", async ({ page, request }) => {
  await start(page, request, { assign: true });
  const header = page.locator("#sessions-page .conversation-heading");
  await header.getByLabel("Maximize session window").click();
  await header.getByRole("button", { name: "payments-api", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/[^/]+$/);
  await expect(page.locator("#sessions-page")).toBeHidden();
  await expect(page.locator("#project-heading")).toHaveText("payments-api");
  await page.goBack();
  await expect(header.getByLabel("Restore session window")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  await header.getByLabel("Restore session window").click();
  await page.locator("#project-issue-dialog-title button").click();
  await expect(page.locator("#sessions-page")).toBeHidden();
  await page.getByRole("button", { name: `Open issue ${title}`, exact: true }).click();
  await expect(header.getByLabel("Maximize session window")).toBeVisible();
  await header.getByLabel("Close agent").click();
  await page.goBack();
  await page.goForward();
  await expect(page.getByRole("button", { name: "Open session Payments API" })).toBeVisible();
  await expect(page.locator("#sessions-page")).toBeHidden();
  expect(await commands(request)).toEqual([]);
});

test("a replacement session generation never inherits a remembered issue window", async ({ page, request }) => {
  await start(page, request, { assign: true });
  await page.locator("#project-issue-dialog-title button").click();
  await expect(page.locator("#sessions-page")).toBeHidden();
  const patch = { generation: "generation-2", title: "Replacement" };
  expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id: PAYMENTS, patch } })).ok()).toBe(true);
  await expect(page.locator(`#session-list [data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", patch.generation);
  await page.getByRole("button", { name: `Open issue ${title}`, exact: true }).click();
  await expect(page.getByRole("button", { name: "Open session Replacement" })).toBeVisible();
  await expect(page.locator("#sessions-page")).toBeHidden();
  expect(await commands(request)).toEqual([]);
});

test("switching workspaces restores the exact issue session unless it was unlinked", async ({ page, request }) => {
  await start(page, request, { assign: true });
  const panel = page.locator("#sessions-page");
  const group = page.locator(`#session-list [data-project="${cwd}"]`);
  const docs = page.locator('#session-list [data-project="/workspace/docs"]');
  const other = docs.locator(`[data-session-id="${DOCS}"]`);
  await panel.getByLabel("Maximize session window").click();
  if (await docs.locator(".project-toggle").getAttribute("aria-expanded") === "false") await docs.locator(".project-toggle").click();
  await other.click();
  await expect(page).toHaveURL(/\/s\/[^/]+$/);
  await page.locator("#message").fill("Other session");
  await group.locator(".project-open").click();
  await expect(panel.getByLabel("Restore session window")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  await other.click();
  await expect(page.locator("#message")).toHaveValue("Other session");
  const data = await project(request);
  data.plan.issues[0].sessionIds = [];
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  await group.locator(".project-open").click();
  await expect(page.getByRole("combobox", { name: "Assign session" })).toBeVisible();
  await expect(panel).toBeHidden();
  expect(await commands(request)).toEqual([]);
});

test("the floating session resizes from the corner and edges without moving its anchor", async ({ page, request }, info) => {
  await start(page, request, { assign: true });
  const panel = page.locator("#sessions-page");
  const corner = panel.getByRole("group", { name: "Resize session window" });
  const left = panel.getByRole("separator", { name: "Resize session window width" });
  const top = panel.getByRole("separator", { name: "Resize session window height" });
  await expect(left).toHaveAttribute("aria-valuenow", /\d+/);
  const initial = await panel.boundingBox();
  const x = initial.x + 3, y = initial.y + 3;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 120, y - 80, { steps: 4 });
  await page.mouse.up();
  const resized = await panel.boundingBox();
  expect(resized.width).toBe(Math.round(initial.width) + 120);
  expect(resized.height).toBe(Math.round(initial.height) + 80);
  expect(resized.x + resized.width).toBe(initial.x + initial.width);
  expect(resized.y + resized.height).toBe(initial.y + initial.height);
  await page.screenshot({ path: info.outputPath("session-resized.png"), animations: "disabled" });
  await panel.getByLabel("Maximize session window").click();
  await expect(left).toBeHidden();
  await panel.getByLabel("Restore session window").click();
  expect(await panel.boundingBox()).toEqual(resized);
  await panel.getByLabel("Close agent").click();
  await page.reload();
  await page.getByRole("button", { name: "Open session Payments API" }).click();
  await expect.poll(() => panel.boundingBox()).toEqual(resized);
  await corner.hover();
  await page.mouse.down();
  await page.mouse.move(x, y);
  await expect.poll(async () => (await panel.boundingBox()).width).toBe(Math.round(initial.width));
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(await panel.boundingBox()).toEqual(resized);
  await left.press("ArrowLeft");
  expect((await panel.boundingBox()).width).toBe(resized.width + 10);
  await panel.locator("#composer-resize").press("End");
  const form = panel.locator("#message-form");
  const expanded = await form.boundingBox();
  await top.press("Home");
  await expect.poll(async () => (await form.boundingBox()).height).toBeLessThan(expanded.height);
  await expect(panel.locator("#message")).toBeInViewport({ ratio: 1 });
  await top.press("End");
  const header = await page.locator(".project-header").boundingBox();
  expect((await panel.boundingBox()).y).toBeGreaterThan(header.y + header.height);
  await corner.dblclick();
  expect(await panel.boundingBox()).toEqual(initial);
  await expect(panel.locator("#message")).toHaveValue("Keep my other draft");
  await page.reload();
  await expect(page.getByRole("button", { name: "Collapse session Payments API" })).toBeVisible();
  await expect.poll(() => panel.boundingBox()).toEqual(initial);
});

test.describe("touch session resize", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("dragging the upper edge preserves the composer and clamps to a shorter screen", async ({ page, request }, info) => {
    await start(page, request, { assign: true });
    const panel = page.locator("#sessions-page");
    const top = panel.getByRole("separator", { name: "Resize session window height" });
    const grip = await top.boundingBox(), initial = await panel.boundingBox();
    const touch = await page.context().newCDPSession(page);
    const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 100 }] });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(async () => (await panel.boundingBox()).height).toBeCloseTo(initial.height + 100, 0);
    expect((await panel.boundingBox()).width).toBe(initial.width);
    await page.screenshot({ path: info.outputPath("session-touch.png"), animations: "disabled" });
    await page.setViewportSize({ width: 320, height: 480 });
    await expect.poll(async () => (await panel.boundingBox()).height).toBeLessThan(480);
    expect((await panel.boundingBox()).x).toBeGreaterThan(0);
    await expect(panel.locator("#message")).toBeInViewport();
    await expect(panel.getByLabel("Close agent")).toBeInViewport();
  });

  test("the narrow header keeps the issue number tappable alongside the session title", async ({ page, request }, info) => {
    await page.setViewportSize({ width: 320, height: 480 });
    await start(page, request, { assign: true });
    const panel = page.locator("#sessions-page");
    await panel.getByLabel("Maximize session window").tap();
    const header = panel.locator(".conversation-heading");
    await expect(header.getByLabel("Restore session window")).toBeVisible();
    await expect(header.getByRole("button", { name: "payments-api", exact: true })).toHaveCount(0);
    await expect(header.getByLabel("Close agent")).toBeInViewport({ ratio: 1 });
    expect((await header.locator("h1").boundingBox()).width).toBeGreaterThan(28);
    await page.screenshot({ path: info.outputPath("issue-agent-narrow.png"), animations: "disabled" });
    await header.getByRole("button", { name: "PAYMENTS-1", exact: true }).tap();
    await expect(page.locator("#issue-title")).toBeVisible();
    await expect(panel.locator("#message")).toHaveValue("Keep my other draft");
  });
});

test("create and dispatch waits for registration and a confirmed assignment on mobile", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const [launch] = await start(page, request, { dispatch: true });
  await expect(page.locator(".conversation-status")).toHaveText("Creating");
  const held = Promise.withResolvers();
  await page.route("**/api/project", async route => { await held.promise; await route.continue(); }, { times: 1 });
  try {
    await register(request, launch);
    await expect(page.locator(".issue-agent-status")).toHaveText("linking");
    expect(await commands(request)).toEqual([]);
  } finally { held.resolve(); }
  await expect(page.locator(".issue-agent-status")).toHaveText("accepted");
  await expect(page.locator("#message")).toHaveValue("");
  const window = page.locator("#sessions-page");
  await expect(page.locator("#issue-title")).toBeVisible();
  await page.evaluate(() => document.documentElement.style.setProperty("--canvas-bottom", "34px"));
  expect((await window.boundingBox()).y).toBeGreaterThan((await page.locator("#issue-title").boundingBox()).y);
  const composer = page.locator("#message-form");
  const input = composer.locator("#message");
  const floating = await window.boundingBox();
  const form = await composer.boundingBox();
  expect(floating.y + floating.height - form.y - form.height).toBeCloseTo(form.x - floating.x, 0);
  const titleSize = await window.locator(".conversation-heading h1").evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  const inputSize = await input.evaluate(el => {
    const style = getComputedStyle(el);
    return parseFloat(style.fontSize) * parseFloat(style.zoom);
  });
  expect(inputSize).toBeCloseTo(titleSize);
  await expect(composer.locator("#input-mode")).toHaveCSS("height", "44px");
  await page.screenshot({ path: info.outputPath("issue-agent-mobile.png"), animations: "disabled" });
  await input.fill("Follow-up ".repeat(12));
  await expect.poll(async () => (await composer.boundingBox()).height).toBeGreaterThan(form.height);
  expect(await input.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  await input.clear();
  await expect.poll(() => composer.boundingBox()).toEqual(form);
  const grip = composer.locator("#composer-resize");
  await grip.press("ArrowUp");
  expect(Math.round((await composer.boundingBox()).height)).toBe(Math.round(form.height) + 10);
  await grip.press("Enter");
  await window.getByLabel("Maximize session window").click();
  await expect(page.locator("#issue-title")).toBeHidden();
  await expect(window.getByRole("button", { name: "PAYMENTS-1", exact: true })).toBeVisible();
  await expect(window.locator(".conversation-heading h1")).toHaveAccessibleName("Issue session");
  await page.screenshot({ path: info.outputPath("issue-agent-expanded-mobile.png"), animations: "disabled" });
  expect((await composer.boundingBox()).height).toBeGreaterThan(form.height);
  expect(await composer.evaluate(el => innerHeight - el.getBoundingClientRect().bottom)).toBe(34);
  await window.getByLabel("Restore session window").click();
  await expect(page.locator("#issue-title")).toBeVisible();
  expect(await composer.boundingBox()).toEqual(form);
  await page.getByRole("button", { name: "Close agent" }).click();
  await expect(page.locator("#issue-title")).toHaveValue(title);
  await expect(page.getByRole("button", { name: "Open session Issue session" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start session" })).toBeHidden();
  await page.screenshot({ path: info.outputPath("issue-session-mobile.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Manage sessions" }).click();
  await expect(page.getByRole("button", { name: "Start session" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Unlink session Issue session" })).toBeVisible();
  await openAssignmentRow(page);
  expect(await commands(request)).toMatchObject([
    { sessionId: sessionId(launch), generation: "issue-launch", text: expect.stringContaining(description) },
  ]);
});

test("closing a starting agent cancels dispatch without cancelling the session link", async ({ page, request }) => {
  const [launch] = await start(page, request, { dispatch: true });
  await page.getByRole("button", { name: "Close agent" }).click();
  await register(request, launch);
  await expect.poll(async () => (await project(request)).plan.issues[0].sessionIds).toEqual([sessionId(launch)]);
  await expect(page.locator("#sessions-page")).toBeHidden();
  expect(await commands(request)).toEqual([]);
});

test("an issue changed while starting is linked but never dispatched unseen", async ({ page, request }) => {
  const [launch] = await start(page, request, { dispatch: true });
  const latest = await project(request);
  latest.plan.issues[0].description = "New scope";
  expect((await request.put("/api/project", { headers, data: latest })).ok()).toBe(true);
  await register(request, launch);
  await expect(page.locator("#toast")).toContainText("issue or assignment changed");
  await expect(page.getByRole("button", { name: /^(Send|Retry) issue$/ })).toHaveCount(0);
  expect(await commands(request)).toEqual([]);
});

async function register(request, launch, directory = cwd) {
  const patch = { id: sessionId(launch), nativeSessionId: launch.id, cwd: directory, pid: 4901,
    generation: "issue-launch", activity: "idle", title: "Issue session" };
  expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id: PAYMENTS, patch } })).ok()).toBe(true);
}

test("issue launch waits for the receipt, keeps the draft unsent and merges only its link after a conflict", async ({ page, request }, info) => {
  const held = Promise.withResolvers();
  let launch;
  try {
    [launch] = await start(page, request, { receipt: held.promise });
    await register(request, launch);
    await expect(page.locator(`#session-list [data-session-id="${sessionId(launch)}"]`)).toBeVisible();
    await expect(page.locator("#message")).toHaveValue("");
    expect((await project(request)).plan.issues[0].sessionIds).toEqual([]);
    await page.route("**/api/project", async route => {
      const latest = await project(request);
      latest.summary = "Changed elsewhere";
      latest.plan.issues[0].title = "Edited while launching";
      latest.plan.issues[0].sessionIds.push(PAYMENTS);
      expect((await request.put("/api/project", { headers, data: latest })).ok()).toBe(true);
      return route.continue();
    }, { times: 1 });
  } finally { held.resolve(); }
  await expect(page.locator(".conversation-identity h1")).toHaveText("Issue session");
  const message = page.locator("#message");
  await expect(message).toHaveValue(/Work on abr issue PAYMENTS-1: Retry declined payments/);
  expect(await message.inputValue()).toContain(`Machine: ${MACHINE}\nProject: ${cwd}`);
  expect(await message.inputValue()).toContain(description);
  await expect.poll(() => project(request)).toMatchObject({ summary: "Changed elsewhere",
    plan: { issues: [{ title: "Edited while launching", sessionIds: [PAYMENTS, sessionId(launch)] }] } });
  await message.fill("My revised draft");
  await page.screenshot({ path: info.outputPath("review-draft.png"), animations: "disabled" });
  await page.locator(`#session-list [data-session-id="${PAYMENTS}"]`).click();
  await expect(message).toHaveValue("Keep my other draft");
  await page.locator(`#session-list [data-session-id="${sessionId(launch)}"]`).click();
  await expect(message).toHaveValue("My revised draft");
  const recorded = await request.post(`${CONTROL_URL}/commands`, { headers });
  expect((await recorded.json()).commands).toEqual([]);
});

test("a rejected issue launch retries explicitly and late registration preserves pending edits and selection", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const starts = await start(page, request, { rejectFirst: true });
  await expect(page.locator("#new-session-dialog").getByRole("alert")).toBeVisible();
  await expect(page.locator("#new-session-directory")).toBeDisabled();
  await expect(page.locator("#new-session-machine")).toBeDisabled();
  await submit(page).click();
  await expect(page.locator(".conversation-status")).toHaveText("Creating");
  await expect.poll(() => starts.length).toBe(2);
  const message = page.locator("#message");
  await message.fill("Draft entered before registration");
  await openSidebar(page);
  await page.locator(`#session-list [data-session-id="${PAYMENTS}"]`).click();
  await register(request, starts[1]);
  await expect.poll(async () => (await project(request)).plan.issues[0].sessionIds).toEqual([sessionId(starts[1])]);
  await expect(message).toHaveValue("Keep my other draft");
  await openSidebar(page);
  await page.locator(`#session-list [data-session-id="${sessionId(starts[1])}"]`).click();
  await expect(message).toHaveValue("Draft entered before registration");
  expect(starts).toHaveLength(2);
});

for (const signOut of [false, true]) test(`issue launch ignores ${signOut ? "registration after sign-out" : "a registration in another directory"}`, async ({ page, request }) => {
  const [launch] = await start(page, request);
  await expect(page.locator(".conversation-status")).toHaveText("Creating");
  if (signOut) {
    await openWorkspaceControls(page);
    await page.locator("#disconnect").click();
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expect(page.locator("#app")).toBeVisible();
  }
  const directory = signOut ? cwd : "/workspace/docs";
  await register(request, launch, directory);
  if (!signOut) {
    await expect(page.locator("#toast")).toContainText("outside this project");
    await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  }
  const group = page.locator(`#session-list [data-project="${directory}"]`);
  const toggle = group.locator(".project-toggle");
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  await group.locator(`[data-session-id="${sessionId(launch)}"]`).click();
  await expect(page.locator("#message")).toHaveValue("");
  expect((await project(request)).plan.issues[0].sessionIds).toEqual([]);
});
