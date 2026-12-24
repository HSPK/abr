import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, expandSessionProjects } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

const headers = { authorization: `Bearer ${TEST_TOKEN}` };
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function select(page, id) {
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${id}"]`).click();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) test.describe(`folded reply cache at ${width}px`, () => {
  test.use({ viewport: { width, height: 960 }, hasTouch: width === 390, isMobile: width === 390 });
  test("a refreshed tail starting inside a folded reply keeps its activity hidden", refreshedActivity);
});

async function refreshedActivity({ page, request }, info) {
  const append = (type, data, seconds, count = 1) => control(request, "events", {
    id: DOCS, type, data, count, timestamp: new Date(Date.UTC(2026, 11, 24, 14, 46, seconds)).toISOString(),
  });
  await append("user.message", { content: "Compare the two strategies." }, 0);
  const start = i => append("tool.execution_start", { toolCallId: `call-${i}`, toolName: i % 2 ? "bash" : "view" }, i + 1);
  const finish = i => append("tool.execution_complete", { toolCallId: `call-${i}`, success: true }, i + 2);
  await start(0);
  await start(1);
  await finish(0);
  await finish(1);
  for (let i = 2; i < 10; i++) {
    if (i === 7) await append("assistant.message", { phase: "commentary", content: "Comparing both strategies." }, 8);
    await start(i);
    await finish(i);
  }
  await append("assistant.message", { phase: "final_answer", content: "Final comparison." }, 139);
  await login(page);
  await select(page, DOCS);
  const events = page.locator("#events");
  const summary = events.getByRole("button", { name: "Thought for 2m 19s" });
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await select(page, PAYMENTS);
  await expect(events).toContainText("Retry strategy");
  // Move the 80-event bootstrap boundary between the two parallel starts.
  await append("session.title_changed", { title: "Updated" }, 140, 57);
  await append("user.message", { content: "Next question" }, 141);
  await append("assistant.message", { phase: "final_answer", content: "Next answer." }, 142);
  const source = await (await request.get(`/api/sessions/${encodeURIComponent(DOCS)}/bootstrap?limit=80`, { headers })).json();
  expect(source.events.events[0].event.data.toolCallId).toBe("call-1");
  const id = source.events.events.at(-1).event.id;
  const updated = page.waitForResponse(async res => new URL(res.url()).pathname === "/api/sessions" && res.ok() &&
    (await res.json()).sessions.some(s => s.id === DOCS && s.lastResponse?.id === id));
  await control(request, "session", { id: DOCS, patch: { lastResponse: { id, completed: true } } });
  await updated;
  await select(page, DOCS);
  await expect(events).toContainText("Next answer.");
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await expect(events.locator(".tool-toggle")).toHaveCount(1);
  await expect(events).not.toContainText("Comparing both strategies.");
  await expect(events).toContainText("Final comparison.");
  const toggle = () => page.viewportSize().width === 390 ? summary.tap() : summary.click();
  await page.screenshot({ path: info.outputPath("refreshed-activity.png"), fullPage: true, animations: "disabled" });
  await toggle();
  await expect(events).toContainText("Comparing both strategies.");
  await expect(events.getByRole("button", { name: /7 tool calls/ })).toHaveCount(1);
  await expect(events.getByRole("button", { name: /3 tool calls/ })).toHaveCount(1);
  await toggle();
  await expect(events.locator(".tool-toggle")).toHaveCount(1);
}

for (const width of [1440, 390]) test(`restoring a working session includes progress in its first frame at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const row = page.locator("#events .running-row");
  await expect(row).toBeVisible();
  const start = await row.getAttribute("data-started-at");
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("Documentation build");
  await expect(page.locator('.session-card[aria-pressed="true"]')).toHaveAttribute("data-session-id", DOCS);
  await expect(row).toHaveCount(0);
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/sync?**", async route => {
    if (route.request().url().includes(encodeURIComponent(PAYMENTS))) await hold;
    await route.continue();
  });
  const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  try {
    await card.evaluate(button => button.addEventListener("click", () => {
      window.firstProgressFrame = new Promise(resolve => requestAnimationFrame(() => {
        const row = document.querySelector("#events .running-row");
        resolve({ start: row?.dataset.startedAt, height: row?.parentElement.getBoundingClientRect().height,
          text: row?.querySelector(".running-elapsed")?.textContent });
      }));
    }, { capture: true, once: true }));
    await select(page, PAYMENTS);
    await expect(page.locator('.session-card[aria-pressed="true"]')).toHaveAttribute("data-session-id", PAYMENTS);
    const first = await page.evaluate(() => window.firstProgressFrame);
    expect(first.start).toBe(start);
    expect(first.text).toMatch(/\d+s$/);
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "restored");
    release();
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
    await expect(row).toHaveAttribute("data-started-at", start);
    expect(await row.evaluate(el => el.parentElement.getBoundingClientRect().height)).toBe(first.height);
  } finally { release(); }
});

test("a different active turn does not light up the cached reply while sync is pending", async ({ page, request }) => {
  await login(page);
  const row = page.locator("#events .running-row");
  await expect(row).toBeVisible();
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("Documentation build");
  const startedAt = new Date().toISOString();
  const changed = page.waitForResponse(async response => new URL(response.url()).pathname === "/api/sessions" &&
    response.ok() && (await response.json()).sessions.some(s => s.id === PAYMENTS && s.usage?.turn?.startedAt === startedAt));
  await control(request, "events", { type: "user.message", data: { content: "Work on the next turn" }, timestamp: startedAt });
  await control(request, "session", { id: PAYMENTS, patch: { usage: { turn: { startedAt, reportedAt: startedAt,
    toolCount: 0, activeToolCount: 0, inputTokens: 0, outputTokens: 0 } } } });
  await changed;
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/sync?**", async route => { await hold; await route.continue(); });
  try {
    await select(page, PAYMENTS);
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "restored");
    await expect(row).toHaveCount(0);
    release();
    await expect(page.locator("#events")).toContainText("Work on the next turn");
    await expect(row).toBeVisible();
  } finally { release(); }
});

for (const width of [1440, 390]) test(`unopened sessions never fetch history, including after reply notifications at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  const reads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.includes(encodeURIComponent(DOCS)) && /\/(bootstrap|sync|events|user-messages|user-overview)$/.test(url.pathname)) reads.push(url);
  });
  await login(page);
  await control(request, "events", { id: DOCS, prefix: "Unopened native reply" });
  await control(request, "session", { id: DOCS, patch: { lastResponse: { id: "unopened", completed: true } } });
  await expect(page.locator("#history-syncing")).toBeHidden();
  await page.waitForTimeout(700);
  expect(reads).toHaveLength(0);
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("Unopened native reply");
  expect(reads.filter(url => url.pathname.endsWith("/bootstrap"))).toHaveLength(1);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390]) test(`six visited sessions retain their windows and drafts without background reads at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { manySessions: 4 });
  const extra = Array.from({ length: 4 }, (_, index) => ({ id: `${MACHINE}:extension:extra-${index}`, text: `Frequent session ${index}` }));
  for (const { id, text } of extra) await control(request, "events", { id, prefix: text });
  const visits = [{ id: DOCS, text: "Documentation build is complete" }, ...extra, { id: PAYMENTS, text: "Retry strategy" }];
  const bootstraps = new Map(), pending = new Set();
  const release = () => { for (const resolve of pending) resolve(); pending.clear(); };
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/bootstrap")) {
      const id = decodeURIComponent(url.pathname.split("/")[3]);
      bootstraps.set(id, (bootstraps.get(id) ?? 0) + 1);
    }
  });
  await login(page);
  for (const { id, text } of visits) {
    await select(page, id);
    await expect(page.locator("#events")).toContainText(text);
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
    await page.locator("#message").fill(`Draft for ${id}`);
  }
  await page.route("**/sync?**", async route => {
    const response = await route.fetch();
    await new Promise(resolve => pending.add(resolve));
    await route.fulfill({ response });
  });
  try {
    for (let round = 0; round < 2; round++) for (const { id, text } of visits) {
      await select(page, id);
      await expect.poll(() => pending.size).toBeGreaterThan(0);
      await expect(page.locator("#events")).toContainText(text);
      await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "restored");
      await expect(page.locator("#message")).toHaveValue(`Draft for ${id}`);
      release();
      await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
    }
    for (const { id } of visits) expect(bootstraps.get(id), id).toBe(1);
    await page.screenshot({ path: info.outputPath("six-visited-sessions.png"), animations: "disabled" });
    expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }))).not.toContain("Documentation build is complete");
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { release(); }
});

test("a visited session with a newer reply reads its current tail without paging through a stale backlog", async ({ page, request }) => {
  await login(page);
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("Documentation build is complete");
  await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
  await select(page, PAYMENTS);
  await control(request, "events", { id: DOCS, count: 401, prefix: "New native reply" });
  const response = await request.get(`/api/sessions/${encodeURIComponent(DOCS)}/bootstrap?limit=80`, { headers });
  const source = await response.json();
  const updated = page.waitForResponse(async response => {
    if (new URL(response.url()).pathname !== "/api/sessions" || !response.ok()) return false;
    return (await response.json()).sessions.some(session => session.id === DOCS && session.lastResponse?.id === source.events.events.at(-1).event.id);
  });
  await control(request, "session", { id: DOCS, patch: { lastResponse: { id: source.events.events.at(-1).event.id, completed: true } } });
  await updated;
  let staleReads = 0;
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.includes(encodeURIComponent(DOCS)) && url.pathname.endsWith("/sync") && Number(url.searchParams.get("after")) < source.highWatermark) staleReads++;
  });
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("New native reply 400");
  expect(staleReads).toBe(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
