import { test, expect } from "@playwright/test";
import { PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { control, login, openSessionSpace, pin } from "./spaces.mjs";

test.use({ serviceWorkers: "block" });
const isHistory = request => /\/api\/sessions\/[^/]+\/(?:bootstrap|sync|events|navigation|messages)(?:\/|$)/.test(new URL(request.url()).pathname);
const toggle = (page, verb) => pin(page, DOCS).getByRole("button", { name: `${verb} conversation`, exact: true }).click();
const log = page => pin(page, DOCS).getByRole("log");
function monitor(page) {
  const reads = [], subscriptions = [];
  page.on("request", item => { if (isHistory(item)) reads.push(item); });
  page.on("websocket", socket => socket.on("framesent", frame => {
    const data = JSON.parse(String(frame.payload));
    if (data.type === "subscribe" || data.type === "subscribe-many") subscriptions.push(data);
  }));
  return { reads, subscriptions };
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("folded session pins stay cold; expanded pins alone subscribe, preserve drafts and catch up", async ({ page, request }) => {
  const { reads, subscriptions } = monitor(page);
  await login(page);
  await openSessionSpace(page, [DOCS, PAYMENTS], { collapsed: true });
  await expect(page.locator(".session-conversation")).toHaveCount(0);
  expect(reads).toHaveLength(0);
  await toggle(page, "Expand");
  await expect(log(page)).toContainText("Documentation build is complete");
  const draft = pin(page, DOCS).getByRole("textbox", { name: "Message Documentation build", exact: true });
  await draft.fill("Keep folded draft");
  expect(reads.every(r => r.url().includes(encodeURIComponent(DOCS)))).toBe(true);
  await expect.poll(() => subscriptions.at(-1)).toEqual({ type: "subscribe-many", sessionIds: [DOCS] });
  await page.reload();
  await expect(draft).toHaveValue("Keep folded draft");
  await expect(page.locator(".session-conversation")).toHaveCount(1);
  await toggle(page, "Collapse");
  await expect(log(page)).toHaveCount(0);
  await expect.poll(() => subscriptions.at(-1)).toEqual({ type: "subscribe", sessionId: null });
  const count = reads.length;
  await control(request, "machine", { id: MACHINE, connected: false });
  await control(request, "events", { id: DOCS, prefix: "Changed while folded" });
  await control(request, "machine", { id: MACHINE, connected: true });
  await page.waitForTimeout(150);
  expect(reads).toHaveLength(count);
  await toggle(page, "Expand");
  await expect(log(page)).toContainText("Changed while folded");
  await expect(draft).toHaveValue("Keep folded draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("all visible expanded pins read and subscribe together while history requests stay bounded", async ({ page, request }) => {
  await control(request, "reset", { manySessions: 12 });
  const { reads, subscriptions } = monitor(page);
  await login(page);
  const { sessions } = await (await page.request.get("/api/sessions")).json();
  const ids = sessions.filter(s => s.adapter === "extension" && s.connected && s.machineId === MACHINE).slice(0, 10).map(s => s.id);
  expect(ids.length).toBe(10);
  let concurrent = 0, maximum = 0;
  await page.route("**/api/sessions/*/*?*", async route => {
    if (!isHistory(route.request())) return route.continue();
    concurrent++; maximum = Math.max(concurrent, maximum);
    try { await new Promise(resolve => setTimeout(resolve, 50)); await route.continue(); }
    finally { concurrent--; }
  });
  await openSessionSpace(page, ids);
  await page.getByRole("button", { name: "Fit canvas", exact: true }).click();
  await expect(page.locator(".session-conversation")).toHaveCount(ids.length);
  await expect.poll(() => [...new Set(reads.map(r => decodeURIComponent(new URL(r.url()).pathname.split("/")[3])))].sort()).toEqual([...ids].sort());
  await expect.poll(() => subscriptions.at(-1)?.sessionIds?.slice().sort()).toEqual([...ids].sort());
  await expect.poll(() => concurrent).toBe(0);
  expect(maximum).toBeLessThanOrEqual(3);
  expect(reads.every(r => {
    const url = new URL(r.url());
    return r.method() === "GET" && Number(url.searchParams.get("limit")) <= 200 &&
      (!url.pathname.endsWith("/events") || url.searchParams.get("compact") === "true");
  })).toBe(true);
  await page.locator("#machines-tab").click();
  const count = reads.length;
  await control(request, "events", { id: ids[0], prefix: "Hidden session update" });
  await page.waitForTimeout(150);
  expect(reads).toHaveLength(count);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("collapsing cancels history error retries and offline polling until the pin reopens", async ({ page, request }) => {
  const { reads } = monitor(page);
  await page.clock.install();
  await page.routeWebSocket("**/bridge/browser", () => {});
  await login(page);
  await openSessionSpace(page, [DOCS], { collapsed: true });
  let fail = true;
  await page.route("**/api/sessions/*/bootstrap?*", route => fail
    ? route.fulfill({ status: 503, json: { error: "History RPC timeout" } }) : route.continue());
  await toggle(page, "Expand");
  await expect(pin(page, DOCS)).toContainText("History unavailable");
  await toggle(page, "Collapse");
  await expect(log(page)).toHaveCount(0);
  const failed = reads.length;
  await page.clock.fastForward(6000);
  expect(reads).toHaveLength(failed);
  fail = false;
  await toggle(page, "Expand");
  await expect(log(page)).toContainText("Documentation build is complete");
  await toggle(page, "Collapse");
  await expect(log(page)).toHaveCount(0);
  const loaded = reads.length;
  await control(request, "events", { id: DOCS, prefix: "Updated without a websocket" });
  await page.clock.fastForward(6000);
  expect(reads).toHaveLength(loaded);
  await toggle(page, "Expand");
  await expect(log(page)).toContainText("Updated without a websocket");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("collapsing aborts in-flight history and reopening starts a fresh read without commands", async ({ page, request }) => {
  await login(page);
  await openSessionSpace(page, [DOCS], { collapsed: true });
  let release, started = false, aborted = false;
  const held = new Promise(resolve => { release = resolve; });
  page.on("requestfailed", item => { if (isHistory(item)) aborted = true; });
  await page.route("**/api/sessions/*/bootstrap?*", async route => {
    if (!started) { started = true; await held; await route.abort(); return; }
    await route.continue();
  });
  try {
    await toggle(page, "Expand");
    await expect.poll(() => started).toBe(true);
    await toggle(page, "Collapse");
    await expect(log(page)).toHaveCount(0);
    await expect.poll(() => aborted).toBe(true);
    release();
    await toggle(page, "Expand");
    await expect(log(page)).toContainText("Documentation build is complete");
    await expect(log(page)).toHaveAttribute("aria-busy", "false");
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { release(); await page.unrouteAll({ behavior: "wait" }); }
});
