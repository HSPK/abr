import { test, expect } from "@playwright/test";
import { imageInfo, imageInputError, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE } from "../../extensions/copilot/image-input.mjs";
import { CONTROL_URL, DOCS, MACHINE, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";
import { expectDisclosure, openSidebar, openWorkspaceControls } from "./panels.mjs";

const headers = { authorization: `Bearer ${TEST_TOKEN}` };
const cwd = "/workspace/services/payments-api";
const url = `/api/project?${new URLSearchParams({ machineId: MACHINE, cwd })}`;
const title = "Retry declined payments";
const description = "Cover declined cards.\nKeep successful payments unchanged.";
const issue = { id: 1, title, description, priority: "High", status: "Todo", labels: ["api"],
  sessionIds: [], relations: [], activity: [] };
const project = async request => (await request.get(url, { headers })).json();
const sessionId = launch => `${MACHINE}:extension:${launch.id}`;
const draftHeader = `Work on erga issue PAYMENTS-1: ${title}

Machine: ${MACHINE}
Project: ${cwd}
Issue: PAYMENTS-1`;
const initialDraft = `${draftHeader}\n\n${description}`;

async function editBeforeSending(page) {
  await page.getByRole("button", { name: "New session options" }).click();
  await page.getByRole("menuitem", { name: "Edit before sending" }).click();
}

async function start(page, request, { receipt, firstError, assign, images, plan, expectedDraft = initialDraft, openOnly } = {}) {
  expect((await request.post(`${CONTROL_URL}/reset`, { headers, data: {} })).ok()).toBe(true);
  const data = { ...await project(request), plan: plan ?? { nextIssue: 2, issues: [{ ...issue, images }], milestones: [], updates: [], resources: [] } };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const starts = [];
  await page.route("**/api/machines/*/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "session-open") return route.fallback();
    expect(route.request().url()).toContain(`/machines/${MACHINE}/`);
    expect(query.cwd).toBe(cwd);
    expect(query.names).toEqual({ project: "payments-api", title: `PAYMENTS-1 ${title}` });
    expect(JSON.stringify(query)).not.toContain(description);
    starts.push(query);
    if (firstError && starts.length === 1) return route.fulfill({ status: firstError, json: { error: "Launch failed" } });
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
  if (openOnly) return starts;
  if (assign) {
    await openAssignmentRow(page);
    await page.getByRole("option", { name: /Payments API/ }).click();
    return starts;
  }
  await editBeforeSending(page);
  await expect(page.locator("#new-session-dialog")).toBeHidden();
  await expect(page.locator("#sessions-page")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue(expectedDraft);
  expect(await commands(request)).toEqual([]);
  expect(starts).toEqual([]);
  await expect(page.getByRole("group", { name: "Session destination" })).toHaveCount(0);
  expect((await project(request)).plan.issues[0].sessionIds).toEqual([]);
  return starts;
}

async function submit(page, starts) {
  const count = starts.length;
  await page.getByRole("button", { name: "Send message" }).click();
  await expect.poll(() => starts.length).toBe(count + 1);
  return starts[count];
}

const commands = async request => (await (await request.post(`${CONTROL_URL}/commands`, { headers })).json()).commands;

async function openAssignmentRow(page) {
  const assign = page.getByRole("button", { name: "Assign session" });
  const start = page.getByRole("button", { name: "Start session", exact: true });
  await expect(assign).toBeVisible();
  const box = await assign.boundingBox();
  const plus = await start.boundingBox();
  expect(plus.x - box.x - box.width).toBeCloseTo(6, 0);
  expect(plus.height).toBe(box.height);
  expect(plus.width).toBeGreaterThan(plus.height);
  await expect(start).toHaveCSS("border-radius", await assign.evaluate(el => getComputedStyle(el).borderRadius));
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
  await expect(comment).toHaveText("Unfinished edit");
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
  const crumb = header.getByRole("button", { name: issue.title, exact: true });
  await expect(header.locator(".project-crumb")).toHaveCount(0);
  await window.getByLabel("Maximize session window").click();
  await expect(editor).toBeHidden();
  expect(await window.boundingBox()).toEqual(workspace);
  await expect(header.getByRole("button", { name: "payments-api", exact: true })).toBeVisible();
  await expect(crumb).toBeVisible();
  await expect(header).not.toContainText("PAYMENTS-1");
  await expect(page.locator("#project-issue-dialog-title")).toHaveCount(1);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await crumb.hover();
  await header.getByRole("button", { name: "Copy issue ID" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("PAYMENTS-1");
  const status = header.getByRole("button", { name: `Status of ${issue.title}` });
  await status.click();
  await page.getByRole("option", { name: "In review" }).click();
  await expect(status).toHaveAttribute("data-value", "In review");
  await expect.poll(async () => (await project(request)).plan.issues[0].status).toBe("In review");
  await expect(header.locator("h1")).toHaveAccessibleName("Payments API");
  await expect(header.locator(".session-indicator")).toBeVisible();
  await page.screenshot({ path: info.outputPath("issue-agent-expanded.png"), animations: "disabled" });
  await crumb.click();
  await expect(page.locator("#issue-detail")).toBeFocused();
  await expect(page.locator("#project-issue-header .issue-symbol")).toHaveAttribute("data-status", "In review");
  await expect(page).toHaveURL(/\/i\/1$/);
  await expect(comment).toHaveText("Unfinished edit");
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
  await expect(comment).toHaveText("Unfinished edit");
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

test("Files collapse and agent window close are distinct actions", async ({ page, request }, info) => {
  await start(page, request, { assign: true });
  const session = page.locator("#sessions-page");
  await session.getByLabel("Maximize session window").click();
  await session.locator("#message-panel-choice").click();
  await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  const header = session.getByRole("group", { name: "Session panel header" });
  const collapse = header.getByRole("button", { name: "Close session tools" });
  await expect(collapse.locator(".icon-panel-right-close")).toBeVisible();
  await expect(header.locator(".icon-close")).toHaveCount(1);
  await expect(header.getByLabel("Close agent").locator(".icon-close")).toBeVisible();
  await expect(header.getByLabel("Restore session window")).toBeVisible();
  await page.screenshot({ path: info.outputPath("files-window-controls.png"), fullPage: true });
  await header.press("ArrowLeft");
  await expect(collapse.locator(".icon-panel-left-close")).toBeVisible();
  await expect(header.getByLabel("Close agent")).toHaveCount(0);
  await header.press("ArrowRight");
  await collapse.click();
  await expect(header).toHaveCount(0);
  await expect(session.locator("#message")).toHaveValue("Keep my other draft");
  await session.getByLabel("Close agent").click();
  await expect(session).toBeHidden();
  await expect(page.locator("#issue-title")).toHaveValue(title);
});

for (const phone of [false, true]) test.describe(`issue ownership on ${phone ? "phone" : "desktop"}`, () => {
  test.use(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {});
  test("adding and promoting a collaborator keeps both sessions and sends no extra prompts", async ({ page, request }, info) => {
    const starts = await start(page, request, { assign: true });
    const activate = locator => phone ? locator.tap() : locator.click();
    const button = name => page.getByRole("button", { name, exact: true });
    const read = async () => (await project(request)).plan.issues[0];
    const lead = page.locator('.issue-link-row[data-role="lead"]');
    await activate(button("Close agent"));
    const agents = page.getByRole("region", { name: "Issue agent" });
    const heading = agents.getByRole("heading", { name: "Agent", exact: true });
    await expect(heading).toBeVisible();
    const position = await heading.boundingBox();
    await expect(lead).toHaveText("Payments API");
    await page.screenshot({ path: info.outputPath("agent-collapsed.png"), fullPage: true, animations: "disabled" });
    await activate(button("Manage sessions"));
    await expect(agents.getByRole("heading", { name: "Collaborators" })).toBeVisible();
    expect(await heading.boundingBox()).toEqual(position);
    await activate(button("Start session"));
    await expect.poll(() => starts.length).toBe(1);
    await expect(page.locator("#sessions-page")).toBeHidden();
    const helper = sessionId(starts[0]);
    await register(request, starts[0]);
    await expect.poll(() => commands(request)).toMatchObject([{ sessionId: helper, text: expect.stringContaining("Role: Collaborator") }]);
    await expect.poll(read).toMatchObject({ leadSessionId: PAYMENTS, sessionIds: [PAYMENTS, helper] });
    await expect(page.locator("#sessions-page")).toBeHidden();
    await activate(button("Open session Issue session"));
    const header = page.locator("#sessions-page .conversation-heading");
    await expect(header).toContainText("Issue session");
    await expect(header).not.toContainText(/linking|linked session|collaborator/i);
    await page.screenshot({ path: info.outputPath("collaborator-header.png"), fullPage: true, animations: "disabled" });
    await activate(button("Close agent"));
    await expect(button("Unlink session Payments API")).toBeHidden();
    await expect(lead).toContainText("Payments API");
    await expect(button("Make Issue session lead")).toBeVisible();
    await page.screenshot({ path: info.outputPath("collaboration.png"), fullPage: true, animations: "disabled" });
    await activate(button("Make Issue session lead"));
    await expect.poll(read).toMatchObject({ leadSessionId: helper, sessionIds: [PAYMENTS, helper] });
    await page.reload();
    await expect(lead).toContainText("Issue session");
    await activate(button("Manage sessions"));
    await expect(button("Make Payments API lead")).toBeVisible();
    await activate(button("Make Payments API lead"));
    await expect.poll(read).toMatchObject({ leadSessionId: PAYMENTS, sessionIds: [PAYMENTS, helper] });
    await activate(button("Unlink session Issue session"));
    await expect.poll(read).toMatchObject({ leadSessionId: PAYMENTS, sessionIds: [PAYMENTS] });
    expect(await commands(request)).toHaveLength(1);
  });
});

test("session chat and session management animate both ways and respect reduced motion", async ({ page, request }) => {
  await start(page, request, { assign: true });
  const panel = page.locator("#sessions-page");
  const pill = page.locator(".issue-session-pill");
  const manage = page.getByRole("button", { name: "Manage sessions" });
  const options = page.locator(".issue-session-options");
  await expect(pill).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => panel.evaluate(el => el.getAnimations().length)).toBe(0);
  const reversal = await pill.evaluate(button => {
    const chat = document.getElementById("sessions-page");
    button.click();
    const [exit] = chat.getAnimations();
    exit.pause();
    exit.currentTime = exit.effect.getTiming().duration / 2;
    const opacity = Number(getComputedStyle(chat).opacity);
    button.click();
    return { opacity, start: Number(chat.getAnimations()[0].effect.getKeyframes()[0].opacity), inert: chat.inert };
  });
  expect(reversal.opacity).toBeGreaterThan(0);
  expect(reversal.opacity).toBeLessThan(1);
  expect(reversal.start).toBeCloseTo(reversal.opacity, 3);
  expect(reversal.inert).toBe(false);
  await expect.poll(() => panel.evaluate(el => el.getAnimations().length)).toBe(0);
  for (const reduced of [false, true]) {
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    await expectDisclosure(pill, panel, false, { floating: true, reduced });
    await expectDisclosure(manage, options, true, { reduced });
    await expectDisclosure(manage, options, false, { reduced });
    await expectDisclosure(pill, panel, true, { floating: true, reduced });
    await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  }
});

test("assigning shows the window immediately and closing it cancels the pending reveal", async ({ page, request }) => {
  const held = Promise.withResolvers();
  await page.route("**/api/project", async route => { await held.promise; await route.continue(); }, { times: 1 });
  try {
    await start(page, request, { assign: true });
    const panel = page.locator("#sessions-page");
    await expect(panel.getByRole("status", { name: "Loading session" })).toBeVisible();
    await expect(panel.locator("#message")).toBeHidden();
    await panel.getByLabel("Close agent").click();
    await expect(panel).toBeHidden();
  } finally { held.resolve(); }
  await expect.poll(async () => (await project(request)).plan.issues[0].sessionIds).toEqual([PAYMENTS]);
  await expect(page.getByRole("button", { name: "Open session Payments API" })).toBeEnabled();
  await expect(page.locator("#sessions-page")).toBeHidden();
  expect(await commands(request)).toEqual([]);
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
  const reopen = page.getByRole("button", { name: `Open issue ${title}`, exact: true });
  const firstFrame = await reopen.evaluate(button => {
    button.click();
    return new Promise(resolve => requestAnimationFrame(() => resolve({
      visible: !!document.querySelector("#sessions-page #workspace").getClientRects().length,
      draft: document.querySelector("#message").value,
      properties: !!document.querySelector(".issue-properties"),
      activity: !!document.querySelector("#issue-entries"),
    })));
  });
  expect(firstFrame).toEqual({ visible: true, draft: "Keep my other draft", properties: false, activity: false });
  await expect(page.locator(".issue-properties")).toBeVisible();
  await expect(page.locator("#issue-comment")).toBeVisible();
  await expect(header.getByLabel("Maximize session window")).toBeVisible();
  await header.getByLabel("Close agent").click();
  await page.goBack();
  await page.goForward();
  await expect(page.getByRole("button", { name: "Open session Payments API" })).toBeVisible();
  await expect(page.locator("#sessions-page")).toBeHidden();
  expect(await commands(request)).toEqual([]);
});

async function otherProjectIssue(page, request) {
  await start(page, request, { assign: true });
  await page.getByLabel("Maximize session window").click();
  const target = new URLSearchParams({ machineId: MACHINE, cwd: "/workspace/docs" });
  const data = await (await request.get(`/api/project?${target}`, { headers })).json();
  data.plan = { nextIssue: 2, issues: [{ ...issue, title: "Review docs", sessionIds: [DOCS] }], milestones: [], updates: [], resources: [] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  await page.locator("#filter-toggle").click();
  await page.locator("#registry-options").getByRole("button", { name: "Issues", exact: true }).click();
  await page.locator("#filter-toggle").click();
  const row = page.locator("#sidebar-issues [data-issue-key]").filter({ hasText: "Review docs" });
  await expect(row).toBeVisible();
  return row;
}

async function holdFirstHistory(page) {
  await page.evaluate(id => {
    const fetch = window.fetch;
    window.historySignals = [];
    window.fetch = (url, options) => {
      if (String(url).startsWith(`/api/sessions/${encodeURIComponent(id)}/bootstrap?`)) {
        window.historySignals.push(options.signal);
        if (window.historySignals.length === 1) return new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
      }
      return fetch(url, options);
    };
  }, DOCS);
  return () => page.evaluate(() => window.historySignals.map(signal => signal.aborted));
}

test("a maximized issue overlaps history with project confirmation without selecting on press", async ({ page, request }) => {
  const row = await otherProjectIssue(page, request);
  const signals = await holdFirstHistory(page);
  const held = Promise.withResolvers();
  const reads = [];
  await page.route(url => url.pathname === "/api/project" && url.searchParams.get("cwd") === "/workspace/docs", async route => {
    reads.push("project");
    await held.promise;
    await route.continue();
  });
  try {
    await row.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, button: 0 });
    await row.dispatchEvent("pointercancel", { pointerType: "touch", isPrimary: true });
    expect(await signals()).toEqual([true]);
    await row.hover();
    await page.mouse.down();
    expect(await signals()).toEqual([true, false]);
    await expect(page.locator("#message")).toHaveValue("Keep my other draft");
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await page.mouse.up();
    await expect(page.getByRole("status", { name: "Loading session" })).toBeVisible();
    await expect(page.locator("#sessions-page #workspace")).toBeHidden();
    expect(await signals()).toEqual([true, false]);
  } finally { held.resolve(); }
  await expect(page.locator("#events")).toContainText("Documentation build");
  await expect(page.locator("#message")).toHaveValue("");
  expect(await signals()).toEqual([true, false]);
  expect(reads).toEqual(["project"]);
  expect(await commands(request)).toEqual([]);
});

test("keyboard navigation prepares history during confirmation and closing cancels it", async ({ page, request }) => {
  const row = await otherProjectIssue(page, request);
  const signals = await holdFirstHistory(page);
  const held = Promise.withResolvers();
  await page.route("**/api/project?*", async route => { await held.promise; await route.continue(); });
  try {
    await row.press("Enter");
    const panel = page.locator("#sessions-page");
    await expect(panel.getByRole("status", { name: "Loading session" })).toBeVisible();
    expect(await signals()).toEqual([false]);
    await panel.getByLabel("Close agent").click();
    expect(await signals()).toEqual([true]);
  } finally { held.resolve(); }
  await expect(page.getByRole("button", { name: "Open session Documentation build" })).toBeEnabled();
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
  const held = Promise.withResolvers();
  await page.route("**/api/project?*", async route => { await held.promise; await route.continue(); }, { times: 1 });
  try {
    await group.locator(".project-open").click();
    await expect(panel.getByRole("status", { name: "Loading session" })).toBeVisible();
    await expect(panel.locator("h1:visible")).toHaveText("Payments API");
    await expect(panel.locator("#workspace")).toBeHidden();
    await expect(page.locator("#issue-detail")).toHaveCount(0);
    expect(await panel.boundingBox()).toEqual(await page.locator("#workspace-pages").boundingBox());
  } finally { held.resolve(); }
  await expect(panel.getByLabel("Restore session window")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  await other.click();
  await expect(page.locator("#message")).toHaveValue("Other session");
  const data = await project(request);
  data.plan.issues[0].sessionIds = [];
  delete data.plan.issues[0].leadSessionId;
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  await group.locator(".project-open").click();
  await expect(page.getByRole("button", { name: "Assign session" })).toBeVisible();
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
    const input = panel.locator("#message");
    await expect(input).toBeVisible();
    await expect(input).not.toBeFocused();
    for (const field of [input, panel.locator("#message-rich")]) {
      await expect(field).toHaveCSS("font-size", "16px");
      await expect(field).toHaveCSS("zoom", "1");
    }
    const bounds = await input.boundingBox();
    await input.tap();
    await page.keyboard.insertText(" typing");
    await expect(input).toBeFocused();
    expect(await input.boundingBox()).toEqual(bounds);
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

  test("the narrow header keeps the issue status and title tappable alongside the session title", async ({ page, request }, info) => {
    await page.setViewportSize({ width: 320, height: 480 });
    await start(page, request, { assign: true });
    const panel = page.locator("#sessions-page");
    await panel.getByLabel("Maximize session window").tap();
    const header = panel.locator(".conversation-heading");
    await expect(header.getByLabel("Restore session window")).toBeVisible();
    await expect(header.getByRole("button", { name: "payments-api", exact: true })).toBeVisible();
    await expect(header.getByLabel("Close agent")).toBeInViewport({ ratio: 1 });
    expect((await header.locator("h1").boundingBox()).width).toBeGreaterThan(80);
    expect((await header.locator(".issue-session-crumb").boundingBox()).width).toBeGreaterThan(100);
    const status = header.getByRole("button", { name: `Status of ${title}` });
    await status.tap();
    await page.getByRole("option", { name: "In progress" }).tap();
    await expect(status).toHaveAttribute("data-value", "In progress");
    await page.screenshot({ path: info.outputPath("issue-agent-narrow.png"), animations: "disabled" });
    await header.getByRole("button", { name: title, exact: true }).tap();
    await expect(page.locator("#issue-title")).toBeVisible();
    await expect(panel.locator("#message")).toHaveValue("Keep my other draft");
  });
});

test("the issue chat launches on first send and delivers the edited message only after linking on mobile", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const starts = await start(page, request);
  await expect(page.locator(".conversation-status")).toBeHidden();
  const message = page.locator("#message");
  await expect(message).not.toBeFocused();
  await page.screenshot({ path: info.outputPath("issue-prefilled-mobile.png"), animations: "disabled", fullPage: true });
  await message.fill("My edited first message");
  expect(await commands(request)).toEqual([]);
  const launch = await submit(page, starts);
  const held = Promise.withResolvers();
  await page.route("**/api/project/issue-session", async route => {
    expect(route.request().postDataJSON()).toEqual({ machineId: MACHINE, cwd, issueId: 1,
      sessionId: sessionId(launch), generation: "issue-launch" });
    await held.promise;
    await route.continue();
  }, { times: 1 });
  try {
    const linking = page.waitForRequest("**/api/project/issue-session");
    await register(request, launch);
    await linking;
    await expect(page.locator("#sessions-page .conversation-heading")).not.toContainText(/linking|linked session/i);
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
    expect(await commands(request)).toEqual([]);
  } finally { held.resolve(); }
  await expect.poll(() => commands(request)).toMatchObject([
    { sessionId: sessionId(launch), generation: "issue-launch", text: "My edited first message" },
  ]);
  expect(starts).toHaveLength(1);
  await expect(message).toHaveValue("");
  const window = page.locator("#sessions-page");
  await expect(page.locator("#issue-title")).toBeVisible();
  await page.evaluate(() => document.documentElement.style.setProperty("--canvas-bottom", "34px"));
  expect((await window.boundingBox()).y).toBeGreaterThan((await page.locator("#issue-title").boundingBox()).y);
  const composer = page.locator("#message-form");
  const input = composer.locator("#message");
  const floating = await window.boundingBox();
  const form = await composer.boundingBox();
  expect(floating.y + floating.height - form.y - form.height).toBeCloseTo(form.x - floating.x, 0);
  await expect(input).toHaveCSS("font-size", "16px");
  await expect(composer.locator("#input-mode")).toHaveCSS("height", "44px");
  await page.screenshot({ path: info.outputPath("issue-agent-mobile.png"), animations: "disabled", fullPage: true });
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
  await expect(window.getByRole("button", { name: title, exact: true })).toBeVisible();
  await expect(window.locator(".conversation-heading h1")).toHaveAccessibleName("Issue session");
  await page.screenshot({ path: info.outputPath("issue-agent-expanded-mobile.png"), animations: "disabled" });
  expect((await composer.boundingBox()).height).toBe(form.height);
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
    { sessionId: sessionId(launch), generation: "issue-launch", text: "My edited first message" },
  ]);
});

for (const override of [false, true]) test(`issue agent draft includes the parent and ${override ? "overridden" : "inherited"} milestone`, async ({ page, request }, info) => {
  const milestones = ["Beta", "Follow-up"].map(title => ({ id: crypto.randomUUID(), title }));
  const child = { ...issue, parentId: 2, milestoneId: override ? milestones[1].id : undefined, description: "" };
  const parent = { ...issue, id: 2, title: "Checkout", milestoneId: milestones[0].id };
  const plan = { nextIssue: 3, issues: [child, parent], milestones, resources: [], updates: [] };
  const expectedDraft = `${draftHeader}\nParent: PAYMENTS-2 — Checkout\nMilestone: ${override ? "Follow-up" : "Beta"}`;
  const starts = await start(page, request, { plan, expectedDraft });
  await page.screenshot({ path: info.outputPath("issue-context.png"), animations: "disabled", fullPage: true });
  const launch = await submit(page, starts);
  await register(request, launch);
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: sessionId(launch), text: expectedDraft }]);
  expect((await project(request)).plan.issues.map(row => row.sessionIds)).toEqual([[sessionId(launch)], []]);
});

test("issue chat loads a saved default before launch and corrects a different registered model before sending", async ({ page, request }) => {
  let reads = 0;
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON().operation !== "session-capabilities") return route.fallback();
    reads++;
    const response = await route.fetch(), reply = await response.json();
    Object.assign(reply.settings, { defaultModel: "other-model", defaultReasoningEffort: "high", defaultContextTier: "long_context" });
    await route.fulfill({ response, json: reply });
  });
  const starts = await start(page, request);
  await expect(page.locator("#composer-model")).toHaveText("other-model");
  expect(starts).toHaveLength(0);
  const launch = await submit(page, starts);
  expect(reads).toBe(1);
  await register(request, launch);
  await expect.poll(() => commands(request)).toMatchObject([
    { sessionId: sessionId(launch), kind: "slash", text: "/model other-model --reasoning high --context long_context" },
    { sessionId: sessionId(launch), kind: "prompt", text: initialDraft },
  ]);
});

test("New stays on the issue and sends once after switching sessions during registration", async ({ page, request }) => {
  const starts = await start(page, request, { openOnly: true });
  await page.getByRole("button", { name: "Start session", exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  await expect(page.locator("#sessions-page")).toBeHidden();
  await page.locator(`#session-list [data-session-id="${PAYMENTS}"]`).click();
  const message = page.locator("#message");
  await expect(message).toHaveValue("Keep my other draft");
  await message.fill("Still working here");
  const launch = starts[0];
  await register(request, launch);
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: sessionId(launch), generation: "issue-launch",
    kind: "prompt", text: initialDraft }]);
  expect((await project(request)).plan.issues[0].sessionIds).toEqual([sessionId(launch)]);
  await expect(message).toHaveValue("Still working here");
  await expect(page.locator("#toast")).not.toContainText("Session started");
  await page.locator(`#session-list [data-session-id="${sessionId(launch)}"]`).click();
  await expect(message).toHaveValue("");
  expect(await commands(request)).toHaveLength(1);
});

test("New starts once with the saved issue and leaves unsent edits in Edit before sending", async ({ page, request }, info) => {
  const starts = await start(page, request);
  await page.locator("#message").fill("Do not send this draft");
  await page.getByRole("button", { name: "Close agent" }).click();
  await expect(page.locator("#sessions-page")).toBeHidden();
  const startButton = page.getByRole("button", { name: "Start session", exact: true });
  await startButton.click();
  await expect(page.locator("#sessions-page")).toBeHidden();
  await expect(page.getByRole("button", { name: "View starting session" })).toBeVisible();
  await expect.poll(() => starts.length).toBe(1);
  expect(await commands(request)).toEqual([]);
  await page.screenshot({ path: info.outputPath("new-starting.png"), animations: "disabled", fullPage: true });
  await page.getByRole("button", { name: "View starting session" }).click();
  await expect(page.locator(".conversation-status")).toHaveText("Creating");
  await register(request, starts[0]);
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: sessionId(starts[0]), kind: "prompt", text: initialDraft }]);
  await page.getByRole("button", { name: "Close agent" }).click();
  await page.getByRole("button", { name: "Manage sessions" }).click();
  await editBeforeSending(page);
  await expect(page.locator("#message")).toHaveValue("Do not send this draft");
  expect(starts).toHaveLength(1);
});

test("New leaves invalid input editable and never submits a correction on reopen", async ({ page, request }) => {
  const plan = { nextIssue: 2, issues: [{ ...issue, description: "Review @file" }], milestones: [], updates: [], resources: [] };
  const starts = await start(page, request, { plan, openOnly: true });
  const startButton = page.getByRole("button", { name: "Start session", exact: true });
  await startButton.click();
  await expect(page.locator("#sessions-page")).toBeHidden();
  await page.getByRole("button", { name: "Review session launch" }).click();
  await expect(page.locator("#input-help")).toContainText("Native @");
  await page.locator("#message").fill("Review file");
  await page.getByRole("button", { name: "Close agent" }).click();
  await page.getByRole("button", { name: "Review session launch" }).click();
  await expect(page.locator("#message")).toHaveValue("Review file");
  expect(starts).toEqual([]);
  expect(await commands(request)).toEqual([]);
});

test("closing and reopening an issue chat keeps the edited local draft without creating a session", async ({ page, request }) => {
  const starts = await start(page, request);
  await page.locator("#message").fill("   ");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await page.locator("#message").fill("Not ready");
  await page.getByRole("button", { name: "Close agent" }).click();
  await expect(page.locator("#sessions-page")).toBeHidden();
  await editBeforeSending(page);
  await expect(page.locator("#message")).toHaveValue("Not ready");
  expect(starts).toHaveLength(0);
  expect((await project(request)).plan.issues[0].sessionIds).toEqual([]);
  expect(await commands(request)).toEqual([]);
  await page.locator("#message").press("Enter");
  await expect.poll(() => starts.length).toBe(1);
  await register(request, starts[0]);
  await expect.poll(() => commands(request)).toMatchObject([{ text: "Not ready" }]);
});

for (const phone of [false, true]) test.describe(`pending issue links on ${phone ? "phone" : "desktop"}`, () => {
  test.use(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {});
  test("New keeps its pending session on the original issue across immediate sidebar switches", async ({ page, request }, info) => {
    await switchPendingIssue(page, request, info, phone);
  });
});

async function switchPendingIssue(page, request, info, phone) {
  const other = { ...issue, id: 2, title: "Another issue" };
  const plan = { nextIssue: 3, issues: [issue, other], milestones: [], updates: [], resources: [] };
  const starts = await start(page, request, { plan, openOnly: true });
  const activate = item => phone ? item.tap() : item.click();
  await openSidebar(page);
  await page.locator("#filter-toggle").click();
  await page.locator("#registry-options").getByRole("button", { name: "Issues", exact: true }).click();
  await page.locator("#filter-toggle").click();
  const row = name => page.locator("#sidebar-issues [data-issue-key]").filter({ hasText: name });
  await expect(row(other.title)).toBeVisible();
  if (phone) await activate(row(title));
  const held = Promise.withResolvers();
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON().operation === "session-capabilities") await held.promise;
    await route.fallback();
  });
  const pending = page.getByRole("button", { name: "View starting session" });
  let id;
  try {
    await activate(page.getByRole("button", { name: "Start session", exact: true }));
    await openSidebar(page);
    await activate(row(other.title));
    await expect(page.locator("#issue-title")).toHaveValue(other.title);
    await expect(pending).toBeHidden();
    await openSidebar(page);
    await activate(row(title));
    await expect(pending).toBeVisible();
    id = await pending.getAttribute("data-pending-session");
    expect(id).toMatch(new RegExp(`^${MACHINE}:extension:[0-9a-f-]{36}$`));
    await expect(row(title)).toHaveAttribute("data-pending-session", id);
    await expect(row(other.title)).not.toHaveAttribute("data-pending-session");
    expect(starts).toHaveLength(0);
    await page.screenshot({ path: info.outputPath("pending-on-return.png"), fullPage: true, animations: "disabled" });
    await openSidebar(page);
    await activate(row(other.title));
  } finally { held.resolve(); }
  await expect.poll(() => starts.length).toBe(1);
  expect(sessionId(starts[0])).toBe(id);
  await register(request, starts[0]);
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: id, text: initialDraft }]);
  await expect(row(title)).toHaveAttribute("data-assigned", id);
  await expect(page.locator("#issue-title")).toHaveValue(other.title);
  await openSidebar(page);
  await activate(row(title));
  await expect(page.locator(`.issue-link-row[data-session-id="${id}"]`)).toBeVisible();
  await expect(page.locator("#sessions-page")).toBeHidden();
  expect((await project(request)).plan.issues.map(row => row.sessionIds)).toEqual([[id], []]);
}

for (const fault of ["none", "lost workspace reply", "missed changes", "lost start reply", "lost link reply", "switch issues"]) {
  test(`Herdr starts and links in place without opening chat: ${fault}`, async ({ page, request }, info) => {
    // Use the fixture's real workspace endpoint, launch receipt and registration, not start()'s synthetic receipt.
    const workspace = `/api/machines/${MACHINE}/workspace`;
    const control = (path, data) => request.post(`${CONTROL_URL}/${path}`, { headers, data });
    expect((await control("reset", {})).ok()).toBe(true);
    const { root, settings } = await (await request.post(workspace, { headers, data: { operation: "session-capabilities" } })).json();
    expect((await request.post(workspace, { headers, data: { operation: "session-launch-settings",
      settings: { ...settings, defaultLauncher: "herdr" } } })).ok()).toBe(true);
    expect((await control("session", { id: PAYMENTS, patch: { cwd: root } })).ok()).toBe(true);
    const projectUrl = `/api/project?${new URLSearchParams({ machineId: MACHINE, cwd: root })}`;
    const read = async () => (await request.get(projectUrl, { headers })).json();
    const other = { ...issue, id: 2, title: "Unrelated issue" };
    const plan = { nextIssue: 3, issues: [issue, other], milestones: [], updates: [], resources: [] };
    expect((await request.put("/api/project", { headers, data: { ...await read(), plan } })).ok()).toBe(true);
    let starting = false, workspaceReads = 0;
    if (fault === "missed changes") await page.routeWebSocket("**/bridge/browser", socket => {
      socket.connectToServer().onMessage(message => {
        if (!starting || JSON.parse(message).type !== "changed") socket.send(message);
      });
    });
    const held = Promise.withResolvers(), receipt = Promise.withResolvers(), launches = [], links = [];
    await page.route("**/api/machines/*/workspace", async route => {
      const query = route.request().postDataJSON();
      if (query.operation === "herdr-workspaces") {
        await held.promise;
        workspaceReads++;
        if (workspaceReads === 1 && fault === "lost workspace reply") return route.abort();
      }
      if (query.operation === "session-open") {
        launches.push(query);
        if (fault === "switch issues") {
          const response = await route.fetch();
          await receipt.promise;
          return route.fulfill({ response });
        }
        if (fault === "lost start reply") {
          expect((await route.fetch()).ok()).toBe(true);
          return route.abort();
        }
      }
      await route.continue();
    });
    await page.route("**/api/project/issue-session", async route => {
      links.push(route.request().postDataJSON());
      if (fault !== "lost link reply") return route.continue();
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await page.locator(`#session-list [data-project="${root}"] .project-open`).click();
    await page.getByRole("tab", { name: "Issues" }).click();
    await page.getByRole("button", { name: `Open issue ${title}`, exact: true }).click();
    try {
      await page.getByRole("button", { name: "Start session", exact: true }).click();
      await expect(page.locator("#sessions-page")).toBeHidden();
      await expect(page.getByRole("button", { name: "View starting session" })).toContainText("Creating");
      if (fault === "switch issues") {
        await page.locator("#project-issue-dialog-title button").click();
        await page.getByRole("button", { name: `Open issue ${other.title}`, exact: true }).click();
      }
      if (fault === "none") await page.screenshot({ path: info.outputPath("herdr-pending.png"), fullPage: true, animations: "disabled" });
      starting = true;
    } finally { held.resolve(); }
    await expect.poll(() => launches.length).toBe(1);
    expect(launches[0]).toMatchObject({ launcher: "herdr", cwd: root });
    const id = sessionId(launches[0]);
    try {
      await expect.poll(async () => (await read()).plan.issues.map(row => row.sessionIds)).toEqual([[id], []]);
      if (fault === "switch issues") {
        expect(links).toEqual([]);
        expect(await commands(request)).toEqual([]);
        await page.locator("#project-issue-dialog-title button").click();
        await page.getByRole("button", { name: `Open issue ${title}`, exact: true }).click();
        await expect(page.locator(`.issue-link-row[data-session-id="${id}"]`)).toBeVisible();
      }
    } finally { receipt.resolve(); }
    await expect.poll(() => commands(request)).toMatchObject([{ sessionId: id, generation: "created-session",
      kind: "prompt", text: expect.stringContaining(`Project: ${root}`) }]);
    await expect(page.locator(`.issue-link-row[data-session-id="${id}"]`)).toBeVisible();
    await expect(page.locator("#sessions-page")).toBeHidden();
    expect(links).toEqual([{ machineId: MACHINE, cwd: root, issueId: 1, sessionId: id, generation: "created-session" }]);
    expect((await read()).plan.issues[0].activity.filter(item => item.text === "Started lead session")).toHaveLength(1);
    expect(workspaceReads).toBe(fault === "lost workspace reply" ? 2 : 1);
    expect(launches).toHaveLength(1);
    if (fault === "none") await page.screenshot({ path: info.outputPath("herdr-linked.png"), fullPage: true, animations: "disabled" });
  });
}

test("an unconfirmed background launch stays reviewable without starting a second process", async ({ page, request }) => {
  const held = Promise.withResolvers();
  const starts = await start(page, request, { openOnly: true });
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON().operation !== "session-open") return route.fallback();
    starts.push(route.request().postDataJSON());
    await held.promise;
    await route.abort();
  });
  try {
    await page.getByRole("button", { name: "Start session", exact: true }).click();
    await expect.poll(() => starts.length).toBe(1);
    await expect(page.locator("#sessions-page")).toBeHidden();
  } finally { held.resolve(); }
  await page.getByRole("button", { name: "Review session launch" }).click();
  await expect(page.locator("#sessions-page").getByRole("alert")).toContainText("Check the session list");
  await expect(page.locator("#message")).toHaveValue(initialDraft);
  await expect(page.locator("#send")).toBeDisabled();
  expect(starts).toHaveLength(1);
  expect(await commands(request)).toEqual([]);
});

test("closing the starting agent sends the edited message once after linking without stealing focus", async ({ page, request }, info) => {
  const starts = await start(page, request);
  await page.locator("#message").fill("Send this in the background");
  await page.locator("#input-mode").click();
  const launch = await submit(page, starts);
  await page.getByRole("button", { name: "Close agent" }).click();
  const link = Promise.withResolvers();
  await page.route("**/api/project/issue-session", route => link.resolve(route), { times: 1 });
  await register(request, launch);
  const route = await link.promise;
  expect(await commands(request)).toEqual([]);
  await route.continue();
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: sessionId(launch), generation: "issue-launch",
    kind: "prompt", text: "Send this in the background", mode: "enqueue" }]);
  expect((await project(request)).plan.issues[0].sessionIds).toEqual([sessionId(launch)]);
  await expect(page.locator("#sessions-page")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  await page.screenshot({ path: info.outputPath("closed-after-send.png"), animations: "disabled", fullPage: true });
  await page.getByRole("button", { name: "Open session Issue session" }).click();
  await expect(page.locator("#message")).toHaveValue("");
  expect(starts).toHaveLength(1);
  expect(await commands(request)).toHaveLength(1);
});

test.describe("touch issue launch", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("tapping New then switching sessions during preflight keeps the model and images", async ({ page, request }, info) => {
    const held = Promise.withResolvers();
    await page.route("**/api/machines/*/workspace", async route => {
      if (route.request().postDataJSON().operation !== "session-capabilities") return route.fallback();
      const response = await route.fetch(), reply = await response.json();
      reply.settings.defaultModel = "other-model";
      await held.promise;
      await route.fulfill({ response, json: reply });
    });
    const expectedDraft = `${initialDraft}\n\n[Image](abr-image:issue.png)`;
    const starts = await start(page, request, { images: [attachment], openOnly: true });
    try {
      await page.getByRole("button", { name: "New session options" }).tap();
      await expect(page.getByRole("menuitem", { name: "Edit before sending" })).toBeVisible();
      await page.screenshot({ path: info.outputPath("new-options-mobile.png"), animations: "disabled", fullPage: true });
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Start session", exact: true }).tap();
      await expect(page.locator("#sessions-page")).toBeHidden();
      await expect(page.getByRole("button", { name: "View starting session" })).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: info.outputPath("pending-mobile.png"), fullPage: true, animations: "disabled" });
      await openSidebar(page);
      await page.locator(`#session-list [data-session-id="${PAYMENTS}"]`).tap();
      await expect(page.locator("#message")).toHaveValue("Keep my other draft");
      expect(starts).toHaveLength(0);
    } finally { held.resolve(); }
    await expect.poll(() => starts.length).toBe(1);
    await register(request, starts[0]);
    await expect.poll(() => commands(request)).toMatchObject([
      { sessionId: sessionId(starts[0]), kind: "slash", text: "/model other-model" },
      { sessionId: sessionId(starts[0]), kind: "prompt", text: expectedDraft, attachments: [attachment] },
    ]);
    await expect(page.locator("#message")).toHaveValue("Keep my other draft");
    await expect(page.locator("#toast")).not.toContainText("Session started");
    await page.screenshot({ path: info.outputPath("switched-mobile.png"), animations: "disabled", fullPage: true });
  });
});

test("reopening the linked session before confirmation keeps a follow-up separate from the first message", async ({ page, request }) => {
  const launch = await submit(page, await start(page, request));
  const held = Promise.withResolvers();
  await page.route("**/api/project/issue-session", async route => {
    const response = await route.fetch();
    await held.promise;
    await route.fulfill({ response });
  });
  try {
    const linking = page.waitForRequest("**/api/project/issue-session");
    await register(request, launch);
    await linking;
    await page.getByRole("button", { name: "Close agent" }).click();
    await page.getByRole("button", { name: "Open session Issue session" }).click();
    await page.locator("#message").fill("My next question");
    expect(await commands(request)).toEqual([]);
  } finally { held.resolve(); }
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: sessionId(launch), text: initialDraft }]);
  await expect(page.locator("#message")).toHaveValue("My next question");
});

test("a rejected background message returns to its own session without retrying", async ({ page, request }) => {
  const starts = await start(page, request);
  let attempts = 0;
  await page.route("**/api/commands", route => {
    attempts++;
    return route.fulfill({ status: 400, json: { error: "Not delivered" } });
  });
  const launch = await submit(page, starts);
  await page.getByRole("button", { name: "Close agent" }).click();
  await register(request, launch);
  await expect(page.locator("#toast")).toContainText("rejected");
  await expect(page.locator("#message")).toHaveValue("Keep my other draft");
  await page.getByRole("button", { name: "Open session Issue session" }).click();
  await expect(page.locator("#message")).toHaveValue(initialDraft);
  expect(attempts).toBe(1);
});

test("an issue changed while starting does not replace the submitted message", async ({ page, request }) => {
  const starts = await start(page, request);
  await page.locator("#message").fill("My scope");
  const launch = await submit(page, starts);
  const latest = await project(request);
  latest.plan.issues[0].description = "New scope";
  expect((await request.put("/api/project", { headers, data: latest })).ok()).toBe(true);
  await register(request, launch);
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: sessionId(launch), text: "My scope" }]);
});

const attachment = { name: "issue.png", mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };

async function oversizedImage(page, wide) {
  const data = await page.evaluate(wide => {
    const canvas = document.createElement("canvas");
    canvas.width = wide ? 3200 : 512;
    canvas.height = wide ? 320 : 512;
    const context = canvas.getContext("2d");
    if (wide) context.fillRect(0, 0, canvas.width, canvas.height);
    else {
      const pixels = context.createImageData(canvas.width, canvas.height);
      for (let i = 0; i < pixels.data.length; i += 65536)
        crypto.getRandomValues(pixels.data.subarray(i, i + 65536));
      context.putImageData(pixels, 0, 0);
    }
    return canvas.toDataURL().split(",")[1];
  }, wide);
  const image = { ...attachment, name: "Large screenshot.png", data };
  expect(Boolean(imageInputError([image]))).toBe(true);
  return image;
}

for (const direct of [true, false]) test.describe(direct ? "New" : "Edit before sending", () => {
  test.use(direct ? { hasTouch: true, viewport: { width: 390, height: 844 } } : {});
  test("issue launch compresses only oversized copies and keeps inline references", async ({ page, request }, info) => {
    const original = await oversizedImage(page, !direct);
    if (direct) expect(Buffer.byteLength(original.data, "base64")).toBeGreaterThan(MAX_IMAGE_BYTES);
    const images = [attachment, original];
    const description = "Before ![large](abr-image:2) after ![small](abr-image:1)";
    const plan = { nextIssue: 2, issues: [{ ...issue, images, description }], milestones: [], updates: [], resources: [] };
    const text = `${draftHeader}\n\nBefore [Image](abr-image:Large%20screenshot.png) after [Image](abr-image:issue.png)`;
    const starts = await start(page, request, { plan, openOnly: direct, expectedDraft: text });
    if (direct) {
      await page.getByRole("button", { name: "Start session", exact: true }).tap();
      await expect(page.locator("#sessions-page")).toBeHidden();
    } else {
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.locator("#events .message-picture img")).toHaveCount(2);
    }
    await expect.poll(() => starts.length).toBe(1);
    expect(await commands(request)).toEqual([]);
    await page.screenshot({ path: info.outputPath("compressed-launch.png"), fullPage: true, animations: "disabled" });
    await register(request, starts[0]);
    await expect.poll(async () => (await commands(request)).length).toBe(1);
    const [command] = await commands(request);
    expect(command).toMatchObject({ sessionId: sessionId(starts[0]), kind: "prompt", text });
    expect(command.attachments).toHaveLength(2);
    const [copy, small] = command.attachments;
    expect(copy.name).toBe(original.name);
    expect(small).toEqual(attachment);
    expect(imageInputError(command.attachments)).toBeUndefined();
    const bytes = Buffer.from(copy.data, "base64");
    expect(bytes.length).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    if (!direct) expect(imageInfo(bytes).width).toBe(MAX_IMAGE_EDGE);
    const saved = (await project(request)).plan.issues[0];
    expect(saved.description).toBe(description);
    expect(saved.images).toEqual(images);
  });
});

test("failed issue image compression preserves the editable draft without starting a session", async ({ page, request }) => {
  const image = await oversizedImage(page, true);
  const starts = await start(page, request, { images: [image], expectedDraft: `${initialDraft}\n\n[Image](abr-image:Large%20screenshot.png)` });
  await page.evaluate(() => { HTMLCanvasElement.prototype.toBlob = callback => callback(null); });
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator("#sessions-page").getByRole("alert")).toContainText("Could not compress Large screenshot.png");
  await expect(page.locator("#message-rich img")).toBeVisible();
  expect(starts).toEqual([]);
  expect(await commands(request)).toEqual([]);
  expect((await project(request)).plan.issues[0].images).toEqual([image]);
});

test("an issue above the agent image budget opens an editable draft without starting a session", async ({ page, request }) => {
  const images = Array.from({ length: 11 }, (_, i) => ({ ...attachment, name: `diagram-${i}.png` }));
  const starts = await start(page, request, { images, openOnly: true });
  await page.getByRole("button", { name: "Start session", exact: true }).click();
  await expect(page.locator("#message-rich img")).toHaveCount(11);
  await expect(page.locator("#action-error")).toContainText("Issue originals are unchanged");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator("#action-error")).toContainText("before sending");
  expect(starts).toEqual([]);
  expect((await project(request)).plan.issues[0].images).toEqual(images);
});

test("issue images stay attached to the chat draft through session registration", async ({ page, request }) => {
  const expectedDraft = `${initialDraft}\n\n[Image](abr-image:issue.png)`;
  const starts = await start(page, request, { images: [attachment], expectedDraft });
  const image = page.locator("#message-rich img");
  await expect(image).toBeVisible();
  const launch = await submit(page, starts);
  await expect(page.locator("#events .event.user .message-picture img")).toHaveAttribute("alt", attachment.name);
  await expect(image).toBeHidden();
  expect(await commands(request)).toEqual([]);
  await register(request, launch);
  await expect.poll(() => commands(request)).toMatchObject([
    { sessionId: sessionId(launch), text: expectedDraft, attachments: [attachment] },
  ]);
});

test("issue handoff keeps inline images in context and appends only unplaced attachments", async ({ page, request }, info) => {
  const milestone = { id: crypto.randomUUID(), title: "Beta" };
  const parent = { ...issue, id: 2, title: "Checkout", milestoneId: milestone.id };
  const extra = { ...attachment, name: "Extra image.png" };
  const example = "`![first](abr-image:2)`";
  const child = { ...issue, parentId: 2, images: [attachment, attachment, extra],
    description: `${example}\n\nBefore![first](abr-image:2)After\n\n**Compare** ![second](abr-image:1) with ![again](abr-image:2).` };
  const plan = { nextIssue: 3, issues: [child, parent], milestones: [milestone], resources: [], updates: [] };
  const first = "[Image](abr-image:Image%202)";
  const expectedDraft = `${draftHeader}\nParent: PAYMENTS-2 — Checkout\nMilestone: Beta\n\n${example}` +
    `\n\nBefore${first}After\n\n**Compare** [Image](abr-image:issue.png) with ${first}.\n\n[Image](abr-image:Extra%20image.png)`;
  const starts = await start(page, request, { plan, expectedDraft });
  const editor = page.locator("#message-rich");
  await expect(editor.getByRole("img")).toHaveCount(4);
  await editor.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.screenshot({ path: info.outputPath("issue-inline-draft.png"), animations: "disabled", fullPage: true });
  const launch = await submit(page, starts);
  await register(request, launch);
  await expect.poll(() => commands(request)).toMatchObject([{
    sessionId: sessionId(launch), text: expectedDraft, attachments: [{ ...attachment, name: "Image 2" }, attachment, extra],
  }]);
  expect((await project(request)).plan.issues[0].description).toBe(child.description);
});

async function register(request, launch, directory = cwd) {
  const patch = { id: sessionId(launch), nativeSessionId: launch.id, cwd: directory, pid: 4901,
    generation: "issue-launch", activity: "idle", title: "Issue session" };
  expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id: PAYMENTS, patch } })).ok()).toBe(true);
}

test("issue launch waits for the receipt and appends only its link after concurrent edits", async ({ page, request }, info) => {
  const held = Promise.withResolvers();
  let launch;
  try {
    const starts = await start(page, request, { receipt: held.promise });
    launch = await submit(page, starts);
    await register(request, launch);
    await expect(page.locator(`#session-list [data-session-id="${sessionId(launch)}"]`)).toBeVisible();
    await expect(page.getByRole("status", { name: "Starting session" })).toContainText(title);
    expect(await commands(request)).toEqual([]);
    expect((await project(request)).plan.issues[0].sessionIds).toEqual([]);
    await page.route("**/api/project/issue-session", async route => {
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
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: sessionId(launch), text: initialDraft }]);
  await expect.poll(() => project(request)).toMatchObject({ summary: "Changed elsewhere",
    plan: { issues: [{ title: "Edited while launching", leadSessionId: PAYMENTS, sessionIds: [PAYMENTS, sessionId(launch)] }] } });
  await message.fill("My revised draft");
  await page.screenshot({ path: info.outputPath("review-draft.png"), animations: "disabled", fullPage: true });
  await page.locator(`#session-list [data-session-id="${PAYMENTS}"]`).click();
  await expect(message).toHaveValue("Keep my other draft");
  await page.locator(`#session-list [data-session-id="${sessionId(launch)}"]`).click();
  await expect(message).toHaveValue("My revised draft");
  const recorded = await request.post(`${CONTROL_URL}/commands`, { headers });
  expect((await recorded.json()).commands).toHaveLength(1);
});

test("a mismatched issue link receipt keeps the draft and never dispatches", async ({ page, request }) => {
  const launch = await submit(page, await start(page, request));
  await page.route("**/api/project/issue-session", route => route.fulfill({
    json: { ...route.request().postDataJSON(), revision: 2, generation: "different" },
  }));
  await register(request, launch);
  await expect(page.locator("#sessions-page").getByRole("alert")).toContainText("link could not be confirmed");
  await expect(page.locator("#message")).toHaveValue(initialDraft);
  expect(await commands(request)).toEqual([]);
});

test("an uncertain issue launch keeps the draft and requires another send after confirmation", async ({ page, request }) => {
  const starts = await start(page, request, { firstError: 503 });
  const message = page.locator("#message");
  await message.fill("Check before retrying");
  await submit(page, starts);
  const allow = page.getByRole("button", { name: "Allow another launch" });
  await expect(allow).toBeVisible();
  await expect(message).toHaveValue("Check before retrying");
  await message.press("Enter");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await allow.click();
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  expect(starts).toHaveLength(1);
  expect(await commands(request)).toEqual([]);
  const launch = await submit(page, starts);
  await register(request, launch);
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: sessionId(launch), text: "Check before retrying" }]);
});

test("a rejected issue launch retries explicitly and delivers after switching sessions", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const starts = await start(page, request, { firstError: 400 });
  const message = page.locator("#message");
  await message.fill("Draft entered before registration");
  await submit(page, starts);
  await expect(page.locator("#sessions-page").getByRole("alert")).toBeVisible();
  await expect(message).toHaveValue("Draft entered before registration");
  await submit(page, starts);
  await expect(page.locator(".conversation-status")).toHaveText("Creating");
  await expect.poll(() => starts.length).toBe(2);
  await expect(page.getByRole("status", { name: "Starting session" })).toContainText("Draft entered before registration");
  await openSidebar(page);
  await page.locator(`#session-list [data-session-id="${PAYMENTS}"]`).click();
  await register(request, starts[1]);
  await expect.poll(async () => (await project(request)).plan.issues[0].sessionIds).toEqual([sessionId(starts[1])]);
  await expect.poll(() => commands(request)).toMatchObject([{ sessionId: sessionId(starts[1]), text: "Draft entered before registration" }]);
  await expect(message).toHaveValue("Keep my other draft");
  await openSidebar(page);
  await page.locator(`#session-list [data-session-id="${sessionId(starts[1])}"]`).click();
  await expect(message).toHaveValue("");
  expect(starts).toHaveLength(2);
  expect(await commands(request)).toHaveLength(1);
});

for (const signOut of [false, true]) test(`issue launch ignores ${signOut ? "registration after sign-out" : "a registration in another directory"}`, async ({ page, request }) => {
  const launch = await submit(page, await start(page, request));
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
