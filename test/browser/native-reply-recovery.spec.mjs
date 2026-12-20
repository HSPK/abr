import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

const mutationRequests = new WeakMap();
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function open(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
test.beforeEach(async ({ request, page }) => {
  await control(request, "reset", { history: 1 });
  const requests = [];
  mutationRequests.set(page, requests);
  page.on("request", request => {
    const method = request.method(), path = new URL(request.url()).pathname;
    if (method === "GET" || method === "POST" && path === "/api/auth/login" ||
        method === "PUT" && path === "/api/session-read-marker") return;
    requests.push(`${method} ${path}`);
  });
});
test.afterEach(async ({ page }) => { expect(mutationRequests.get(page)).toEqual([]); });

for (const width of [1440, 390]) test(`recovering a short reply never drops the preceding messages at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { smoothHistory: 30 });
  await open(page);
  await expect(page.locator("#events")).toContainText("Response 0029");
  await expect(page.locator("#history-syncing")).toBeHidden();
  await page.evaluate(() => {
    const viewport = document.getElementById("events");
    window.missingPreviousReply = false;
    new MutationObserver(() => {
      if (!viewport.textContent.includes("Response 0029")) window.missingPreviousReply = true;
    }).observe(viewport, { childList: true, subtree: true, characterData: true });
  });
  await page.route("**/api/sessions/**/sync?*", async route => {
    const response = await route.fetch(), data = await response.json();
    data.events.events = data.events.events.filter(entry => !entry.event.data.content?.startsWith("Short recovered reply"));
    await route.fulfill({ response, json: data });
  });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/events?*", async route => {
    if (new URL(route.request().url()).searchParams.has("before")) await gate;
    await route.continue();
  });
  try {
    await control(request, "reply-recovery", { content: "Short recovered reply." });
    await expect(page.locator("#events")).toContainText("Short recovered reply.");
    await expect(page.locator("#events")).toContainText("Response 0029");
    expect(await page.evaluate(() => window.missingPreviousReply)).toBe(false);
    release();
    await expect(page.locator("#history-syncing")).toBeHidden();
    expect(await page.evaluate(() => window.missingPreviousReply)).toBe(false);
    expect((await control(request, "commands")).commands).toEqual([]);
  } finally { release(); }
});

test("a reply beyond a lagging sync prepares adjacent history before replacing the visible messages", async ({ page, request }) => {
  await control(request, "reset", { smoothHistory: 30 });
  await open(page);
  await expect(page.locator("#events")).toContainText("Response 0029");
  await expect(page.locator("#history-syncing")).toBeHidden();
  await page.route("**/api/sessions/**/sync?*", async route => {
    const response = await route.fetch(), data = await response.json();
    data.events.events = [];
    await route.fulfill({ response, json: data });
  });
  let release, entered = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/events?*", async route => {
    if (new URL(route.request().url()).searchParams.has("before")) { entered = true; await gate; }
    await route.continue();
  });
  try {
    await control(request, "reply-recovery", { content: "Short recovered reply." });
    await expect.poll(() => entered).toBe(true);
    await expect(page.locator("#events")).toContainText("Response 0029");
    await expect(page.locator("#events")).not.toContainText("Short recovered reply.");
    release();
    await expect(page.locator("#events")).toContainText("Short recovered reply.");
    await expect(page.locator("#events")).toContainText("Response 0029");
    await expect(page.locator("#events")).toContainText("Create the worktree once");
    expect((await control(request, "commands")).commands).toEqual([]);
  } finally { release(); }
});

for (const width of [1440, 390]) test(`receipt-only startup, refresh and reopen recover an out-of-tail reply at ${width}px without commands`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reply-recovery", { trailing: 3000 });
  await open(page);
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  await page.reload();
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("native-reply-recovered.png"), fullPage: true, animations: "disabled" });
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("a transient lazy native body failure retries reads automatically rather than caching a permanent placeholder", async ({ page, request }) => {
  const data = await control(request, "reply-recovery");
  const replyId = data.sessions.find(session => session.id === PAYMENTS).lastResponse.id;
  let reads = 0;
  await page.route(`**/events/${replyId}*`, async route => {
    if (++reads === 1) await route.fulfill({ status: 504, json: { error: "Native history RPC timed out", code: "history_unavailable" } });
    else await route.continue();
  });

  await open(page);
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  expect(reads).toBeGreaterThan(1);
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("offline startup resumes native history reads automatically after reconnect and generation adoption", async ({ page, request }) => {
  await control(request, "reply-recovery");
  await control(request, "session", { id: PAYMENTS, patch: { connected: false } });
  await control(request, "native-history", { unavailable: true });
  await open(page);
  await expect(page.locator("#history-source-notice")).toContainText("unavailable");
  await page.locator("#message").fill("Keep this draft; never send it for recovery.");
  await control(request, "native-history", { unavailable: false, notify: false });
  await control(request, "session", { id: PAYMENTS, patch: { connected: true, generation: "reconnected-extension" } });
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  await expect(page.locator("#message")).toHaveValue("Keep this draft; never send it for recovery.");
  await expect(page.locator("#history-source-notice")).toBeHidden();
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("a late old-generation detail cannot replace a reply recovered through the new binding", async ({ page, request }) => {
  const data = await control(request, "reply-recovery");
  const replyId = data.sessions.find(session => session.id === PAYMENTS).lastResponse.id;
  let release, started, reads = 0;
  const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { started = resolve; });
  await page.route(`**/events/${replyId}*`, async route => {
    if (++reads !== 1) { await route.continue(); return; }
    const response = await route.fetch(), data = await response.json();
    started();
    await gate;
    data.event.data.content = "STALE_GENERATION_BODY";
    await route.fulfill({ response, json: data });
  });
  try {
    await open(page);
    await entered;
    await control(request, "session", { id: PAYMENTS, patch: { generation: "new-extension-binding" } });
    await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
    expect(reads).toBeGreaterThan(1);
  } finally { release(); }
  await expect(page.locator("#events")).not.toContainText("STALE_GENERATION_BODY");
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("stale native index epochs reset paging and reread the same recorded reply", async ({ page, request }) => {
  const data = await control(request, "reply-recovery", { trailing: 3000 });
  const replyId = data.sessions.find(session => session.id === PAYMENTS).lastResponse.id, epochs = [];
  await page.route(`**/events/${replyId}*`, async route => {
    epochs.push(new URL(route.request().url()).searchParams.get("historyEpoch"));
    if (epochs.length === 1) await control(request, "native-history", { rotate: true, notify: false });
    await route.continue();
  });
  await open(page);
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  expect(new Set(epochs).size).toBeGreaterThan(1);
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("a temporarily missing recorded event is not a permanent placeholder", async ({ page, request }) => {
  const data = await control(request, "reply-recovery");
  const replyId = data.sessions.find(session => session.id === PAYMENTS).lastResponse.id;
  let reads = 0;
  await page.route(`**/events/${replyId}*`, async route => {
    if (++reads === 1) await route.fulfill({ status: 404, json: { error: "Native event is not committed yet", code: "history_unavailable" } });
    else await route.continue();
  });
  await open(page);
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  expect(reads).toBeGreaterThan(1);
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("confirmed missing history on an ended session is distinct from temporary read failure and can recover when restored", async ({ page, request }) => {
  await control(request, "reply-recovery");
  await control(request, "native-history", { unavailable: true });
  await open(page);
  await expect(page.locator("#history-source-notice")).toContainText("unavailable");
  // Ended sessions leave the sidebar, but the selected conversation is restored on reload.
  await control(request, "session", { id: PAYMENTS, patch: { connected: false, nativeDirectory: "missing", processState: "missing" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveCount(0);
  await page.reload();
  await expect(page.locator("#history-source-notice")).toContainText("Restore that history to recover the recorded reply");
  await expect(page.locator("#history-source-notice")).not.toContainText("request was not sent");
  await control(request, "native-history", { unavailable: false, notify: false });
  await control(request, "session", { id: PAYMENTS, patch: { connected: true, nativeDirectory: "present", processState: "present" } });
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("restoring native history retries a failed body even while the extension remains offline", async ({ page, request }) => {
  const data = await control(request, "reply-recovery");
  const replyId = data.sessions.find(session => session.id === PAYMENTS).lastResponse.id;
  let release, started, reads = 0;
  const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { started = resolve; });
  await page.route(`**/events/${replyId}*`, async route => {
    if (++reads !== 1) { await route.continue(); return; }
    started();
    await gate;
    await route.fulfill({ status: 502, json: { code: "history_missing", error: "Native journal is missing" } });
  });
  try {
    await open(page);
    await entered;
    await control(request, "native-history", { unavailable: true, notify: false });
    await control(request, "session", { id: PAYMENTS, patch: { connected: false, nativeDirectory: "missing", processState: "missing" } });
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  } finally { release(); }
  await expect(page.locator("#history-source-notice")).toContainText("Restore that history to recover the recorded reply");
  await control(request, "native-history", { unavailable: false });
  await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  expect(reads).toBeGreaterThan(1);
  expect((await control(request, "commands")).commands).toEqual([]);
});
