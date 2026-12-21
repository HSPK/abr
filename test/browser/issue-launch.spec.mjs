import { test, expect } from "@playwright/test";
import { CONTROL_URL, MACHINE, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";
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

async function start(page, request, { receipt, rejectFirst } = {}) {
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
  await page.getByRole("button", { name: "Start session", exact: true }).click();
  await expect(submit(page)).toBeEnabled();
  await expect(page.locator("#new-session-machine")).toBeDisabled();
  await expect(page.locator("#new-session-directory")).toBeDisabled();
  await expect(page.locator("#new-session-directory")).toHaveValue(cwd);
  expect(starts).toHaveLength(0);
  await submit(page).click();
  await expect.poll(() => starts.length).toBe(1);
  return starts;
}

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
