import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { refreshWorkspace } from "./panels.mjs";

test.use({ serviceWorkers: "block" });

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request) {
  await control(request, "reset");
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
}
const docsGroup = page => page.getByRole("button", { name: "Toggle group docs", exact: true });
const docs = page => page.locator(`.board-panel[data-session-id="${DOCS}"]`);
const isHistory = item => /\/api\/sessions\/[^/]+\/(?:bootstrap|sync|events|navigation|messages)(?:\/|$)/.test(new URL(item.url()).pathname);
function monitor(page) {
  const reads = [], subscriptions = [];
  page.on("request", item => { if (isHistory(item)) reads.push(item); });
  page.on("websocket", socket => socket.on("framesent", frame => {
    const value = JSON.parse(String(frame.payload));
    if (value.type === "subscribe" || value.type === "subscribe-many") subscriptions.push(value);
  }));
  return { reads, subscriptions };
}

test("projects start collapsed without history reads; expansion survives refresh and new projects stay collapsed", async ({ page, request }) => {
  const { reads, subscriptions } = monitor(page);
  await login(page, request);
  await page.locator("#boards-tab").click();
  await expect(page.locator(".board-section")).toHaveCount(3);
  await expect(page.locator(".board-section-heading [aria-expanded=true]")).toHaveCount(0);
  await expect(page.locator(".board-panel, .board-lanes")).toHaveCount(0);
  await refreshWorkspace(page);
  await page.waitForTimeout(150);
  expect(reads).toHaveLength(0);
  expect(subscriptions.at(-1)).toEqual({ type: "subscribe", sessionId: null });
  await docsGroup(page).click();
  await expect(docs(page).getByRole("log")).toContainText("Documentation build is complete");
  await docs(page).getByRole("textbox").fill("Keep this draft");
  expect(reads.every(item => item.url().includes(encodeURIComponent(DOCS)))).toBe(true);
  await expect.poll(() => subscriptions.at(-1)).toEqual({ type: "subscribe-many", sessionIds: [DOCS] });
  await page.reload();
  await expect(docsGroup(page)).toHaveAttribute("aria-expanded", "true");
  await expect(docs(page).getByRole("textbox")).toHaveValue("Keep this draft");
  await expect(page.locator(".board-panel")).toHaveCount(1);
  await control(request, "session", { id: PAYMENTS, patch: { cwd: "/workspace/new-project" } });
  await expect(page.getByRole("button", { name: "Toggle group new-project", exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".board-panel")).toHaveCount(1);
  await docsGroup(page).click();
  await expect(page.locator(".board-panel")).toHaveCount(0);
  await page.reload();
  await expect(docsGroup(page)).toHaveAttribute("aria-expanded", "false");
  const count = reads.length;
  await control(request, "events", { id: DOCS, prefix: "Written while collapsed" });
  await refreshWorkspace(page);
  await page.waitForTimeout(150);
  expect(reads).toHaveLength(count);
  await docsGroup(page).click();
  await expect(docs(page).getByRole("log")).toContainText("Written while collapsed");
  await expect(docs(page).getByRole("textbox")).toHaveValue("Keep this draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("collapsed projects unsubscribe, ignore reconnect and generation changes, then catch up read-only", async ({ page, request }) => {
  const { reads, subscriptions } = monitor(page);
  await login(page, request);
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#events")).toContainText("Documentation build is complete");
  await page.locator("#boards-tab").click();
  await expect.poll(() => subscriptions.at(-1)).toEqual({ type: "subscribe", sessionId: null });
  await docsGroup(page).click();
  await expect(docs(page).getByRole("log")).toContainText("Documentation build is complete");
  await docsGroup(page).click();
  await expect(page.locator(".session-conversation")).toHaveCount(0);
  await expect.poll(() => subscriptions.at(-1)).toEqual({ type: "subscribe", sessionId: null });
  const count = reads.length;
  await control(request, "native-history", { id: DOCS, replace: true });
  await control(request, "session", { id: DOCS, patch: { generation: "generation-2" } });
  await control(request, "machine", { id: MACHINE, connected: false });
  await control(request, "machine", { id: MACHINE, connected: true });
  await refreshWorkspace(page);
  await page.waitForTimeout(150);
  expect(reads).toHaveLength(count);
  await docsGroup(page).click();
  await expect(docs(page).getByRole("log")).toContainText("Reply from rewritten native history");
  await expect(docs(page).getByRole("log")).not.toContainText("Documentation build is complete");
  await docsGroup(page).click();
  await docsGroup(page).click();
  await expect(docs(page).getByRole("log")).toContainText("Reply from rewritten native history");
  await expect.poll(() => subscriptions.at(-1)).toEqual({ type: "subscribe-many", sessionIds: [DOCS] });
  await page.locator("#sessions-tab").click();
  await expect.poll(() => subscriptions.at(-1)).toEqual({ type: "subscribe", sessionId: DOCS });
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("collapsing cancels history error retries and offline polling until the project is reopened", async ({ page, request }) => {
  const { reads } = monitor(page);
  await page.clock.install();
  await page.routeWebSocket("**/bridge/browser", () => {});
  await login(page, request);
  let fail = true;
  await page.route("**/api/sessions/*/bootstrap?*", async route => {
    if (fail) await route.fulfill({ status: 503, json: { error: "History RPC timeout" } });
    else await route.continue();
  });
  await page.locator("#boards-tab").click();
  await docsGroup(page).click();
  await expect(docs(page)).toContainText("History unavailable");
  await docsGroup(page).click();
  const failedReads = reads.length;
  await page.clock.fastForward(6000);
  await page.waitForTimeout(150);
  expect(reads).toHaveLength(failedReads);
  fail = false;
  await docsGroup(page).click();
  await expect(docs(page).getByRole("log")).toContainText("Documentation build is complete");
  await docsGroup(page).click();
  const loadedReads = reads.length;
  await control(request, "events", { id: DOCS, prefix: "Updated without a websocket" });
  await page.clock.fastForward(6000);
  await page.waitForTimeout(150);
  expect(reads).toHaveLength(loadedReads);
  await docsGroup(page).click();
  await expect(docs(page).getByRole("log")).toContainText("Updated without a websocket");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("collapsing aborts in-flight panel history and reopening starts a fresh read without commands", async ({ page, request }) => {
  await login(page, request);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let first = true, started = false, aborted = false;
  page.on("requestfailed", item => { if (isHistory(item)) aborted = true; });
  await page.route("**/api/sessions/*/bootstrap?*", async route => {
    if (first) { first = false; started = true; await held; await route.abort(); return; }
    await route.continue();
  });
  try {
    await page.locator("#boards-tab").click();
    await docsGroup(page).click();
    await expect.poll(() => started).toBe(true);
    await docsGroup(page).click();
    await expect(docs(page)).toHaveCount(0);
    await expect.poll(() => aborted).toBe(true);
    release();
    await docsGroup(page).click();
    await expect(docs(page).getByRole("log")).toContainText("Documentation build is complete");
    await expect(docs(page).getByRole("log")).toHaveAttribute("aria-busy", "false");
    await docsGroup(page).click();
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { release(); await page.unrouteAll({ behavior: "wait" }); }
});
