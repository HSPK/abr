import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { openMachine, openUserIndex } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("opening message navigation before bootstrap finishes never claims the conversation has no users", async ({ page, request }) => {
  await control(request, "reset", { smoothHistory: 10 });
  let release, blocked = false;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch();
    blocked = true;
    await held;
    await route.fulfill({ response });
  });
  try {
    await login(page);
    await expect.poll(() => blocked).toBe(true);
    await page.getByRole("slider", { name: "Conversation overview", exact: true }).press("Enter");
    await expect(page.locator("#user-index-panel")).toBeVisible();
    await expect(page.locator("#user-index-empty")).toHaveText("Loading messages…");
    await expect(page.locator("#user-index-panel")).not.toContainText("No user messages.");
    release();
    await expect(page.locator(".message-marker")).toHaveCount(10);
    await expect(page.locator("#user-index-empty")).toBeHidden();
  } finally { release(); }
});

test("background indexing yields to a ranged viewport fill, but explicitly opening the index does not", async ({ page, request }) => {
  await control(request, "reset", { smoothHistory: 120 });
  let release, filling = false, overviews = 0;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch(), data = await response.json();
    data.events.events = data.events.events.slice(-2);
    data.events.scanBefore = data.events.oldestCursor = data.events.events[0].sequence;
    data.events.hasEarlier = data.users.hasEarlier = true;
    await route.fulfill({ response, json: data });
  });
  await page.route("**/events?**", async route => {
    if (new URL(route.request().url()).searchParams.has("before")) { filling = true; await held; }
    await route.continue();
  });
  page.on("request", item => { if (item.url().includes("/user-overview?")) overviews++; });
  try {
    await login(page);
    await expect.poll(() => filling).toBe(true);
    await page.waitForTimeout(300);
    expect(overviews).toBe(0);
    await openUserIndex(page);
    await expect(page.locator(".message-marker").first()).toBeVisible();
    expect(overviews).toBe(1);
  } finally { release(); }
});

test("the first two index openings show indexing until a partial source is ready, not a false empty list", async ({ page, request }, info) => {
  await control(request, "reset", { smoothHistory: 120 });
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch(), data = await response.json();
    data.events.events = data.events.events.filter(item => item.event.type !== "user.message");
    data.events.oldestCursor = data.events.events[0]?.sequence ?? null;
    data.events.scanBefore = data.events.oldestCursor ?? 1;
    data.users.messages = [];
    data.users.oldestCursor = null;
    data.users.hasEarlier = true;
    await route.fulfill({ response, json: data });
  });
  let release, reads = 0, windows = 0;
  const held = new Promise(resolve => { release = resolve; });
  page.on("request", item => { if (item.url().includes("/user-window?")) windows++; });
  await page.route("**/user-overview?**", async route => {
    const count = ++reads, response = await route.fetch(), data = await response.json();
    if (count === 1) return route.fulfill({ response, json: { ...data, window: undefined, total: 0, samples: [], complete: false, scannedThrough: 1 } });
    await held;
    return route.fulfill({ response, json: { ...data, complete: true } });
  });
  try {
    await login(page);
    await expect.poll(() => reads).toBe(2);
    for (let count = 0; count < 2; count++) {
      await page.getByRole("slider", { name: "Conversation overview", exact: true }).press("Enter");
      await expect(page.locator("#user-index-panel")).toBeVisible();
      await expect(page.locator("#user-index-empty")).toHaveText("Indexing messages…");
      await expect(page.locator("#user-index-panel")).not.toContainText("No user messages.");
      if (count === 0) await page.locator("#user-index-close").click();
    }
    release();
    await expect(page.locator(".message-marker")).not.toHaveCount(0);
    await expect(page.locator("#user-index-empty")).toBeHidden();
    await expect(page.locator(".navigation-summary")).toHaveText("97–120 / 120");
    expect(reads).toBe(2);
    expect(windows).toBe(0);
    await page.screenshot({ path: info.outputPath("first-open-index.png"), animations: "disabled" });
  } finally { release(); }
});

test("a bundled window from another session is rejected before it can populate the message list", async ({ page, request }) => {
  await control(request, "reset", { smoothHistory: 120 });
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch(), data = await response.json();
    data.users.messages = data.users.messages.slice(-1);
    data.users.oldestCursor = data.users.messages[0].sequence;
    await route.fulfill({ response, json: data });
  });
  await page.route("**/user-overview?**", async route => {
    const response = await route.fetch(), data = await response.json();
    expect(new URL(route.request().url()).searchParams.get("includeWindow")).toBe("true");
    data.window.entries[0].sessionId = DOCS;
    data.window.entries[0].preview = "Wrong session preview";
    await route.fulfill({ response, json: data });
  });
  await login(page);
  await openUserIndex(page);
  await expect(page.locator(".navigation-error")).toContainText("Message index unavailable");
  await expect(page.locator("#user-index-panel")).not.toContainText("Wrong session preview");
});

for (const count of [20, 120]) test(`opening the index reuses ${count === 20 ? "complete overview samples" : "the loaded tail"} without another window read`, async ({ page, request }) => {
  await control(request, "reset", { smoothHistory: count });
  await page.route("**/user-overview?**", async route => {
    expect(new URL(route.request().url()).searchParams.get("includeWindow")).toBe(count === 20 ? "true" : "false");
    const response = await route.fetch(), data = await response.json();
    expect(data.window).toBeUndefined();
    await route.fulfill({ response, json: data });
  });
  if (count === 20) await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch(), data = await response.json();
    data.users.messages = data.users.messages.slice(-1);
    data.users.oldestCursor = data.users.messages[0]?.sequence ?? null;
    data.users.hasEarlier = true;
    await route.fulfill({ response, json: data });
  });
  let reads = 0;
  await page.route("**/user-window?**", route => {
    reads++;
    return route.fulfill({ status: 503, json: { error: "This range is already available in memory" } });
  });
  await login(page);
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", String(count));
  await openUserIndex(page);
  await expect(page.locator(".navigation-summary")).toHaveText(count === 20 ? "1–20 / 20" : "97–120 / 120");
  await expect(page.locator(".message-marker").filter({ hasText: `User request ${String(count - 1).padStart(4, "0")}` })).toBeVisible();
  await expect(page.locator("#user-index-panel")).not.toContainText("No user messages.");
  await expect(page.locator(".navigation-error")).toHaveCount(0);
  expect(reads).toBe(0);
  await page.locator("#user-index-close").click();
  await openUserIndex(page);
  await expect(page.locator(".navigation-summary")).toHaveText(count === 20 ? "1–20 / 20" : "97–120 / 120");
  await expect(page.locator(".message-marker").filter({ hasText: `User request ${String(count - 1).padStart(4, "0")}` })).toBeVisible();
  expect(reads).toBe(0);
});

test("complete empty user history hides the message navigation entry", async ({ page }) => {
  await login(page);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "0");
  await expect(page.locator("#user-message-rail")).toBeHidden();
  await expect(page.locator("#user-index-panel")).toBeHidden();
  await expect(page.locator('[aria-label="Loading message index"]')).toBeHidden();
});

for (const width of [1440, 390]) test(`large-source navigation automatically fills its ticks without blocking reading at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { smoothHistory: 120 });
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch(), data = await response.json();
    data.events.scanBefore = data.events.oldestCursor ?? 1;
    data.users.messages = data.users.messages.slice(-1);
    data.users.oldestCursor = data.users.messages[0]?.sequence ?? null;
    data.users.hasEarlier = true;
    await route.fulfill({ response, json: data });
  });
  let overviewReads = 0, windowReads = 0, release;
  page.on("request", request => { if (request.url().includes("/user-window?")) windowReads++; });
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/user-overview?**", async route => {
    overviewReads++;
    const response = await route.fetch(), data = await response.json();
    if (overviewReads === 1) return route.fulfill({ response, json: { ...data, window: undefined, total: 1, samples: data.samples.slice(0, 1), complete: false, scannedThrough: 1 } });
    await held;
    await route.fulfill({ response, json: { ...data, complete: true } });
  });
  try {
    await login(page);
    await expect(page.locator("#events")).toContainText("Response 0119");
    await page.locator("#message").fill("Keep reading while the index is built.");
    const rail = page.getByRole("slider", { name: "Conversation overview", exact: true });
    await expect.poll(() => overviewReads).toBeGreaterThanOrEqual(2);
    await expect(rail).toHaveAttribute("aria-valuetext", "Indexing messages");
    await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "unknown");
    await expect(page.locator("#user-index-panel")).toBeHidden();
    await expect(page.locator("#events")).toContainText("Response 0119");
    await expect(page.locator("#history-source-notice")).toBeHidden();
    await expect(page.locator("#message")).toHaveValue("Keep reading while the index is built.");
    const inserts = await rail.evaluateHandle(track => {
      const batches = [];
      const observer = new MutationObserver(records => {
        for (const record of records) {
          const count = [...record.addedNodes].filter(node => node.matches?.(".overview-marker[data-start]")).length;
          if (count) batches.push(count);
        }
      });
      observer.observe(track, { childList: true });
      return { observer, batches };
    });
    release();
    await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "120");
    await expect.poll(() => page.locator(".overview-marker").count()).toBeGreaterThan(1);
    expect(await inserts.evaluate(({ observer, batches }) => {
      observer.disconnect();
      return batches;
    })).toEqual([await rail.locator(".overview-marker").count()]);
    expect(await page.locator(".overview-marker").count()).toBeLessThanOrEqual(48);
    expect(windowReads).toBe(0);
    await expect(page.locator("#user-index-panel")).toBeHidden();
    await expect(page.locator("#message")).toBeFocused();
    await page.screenshot({ path: info.outputPath("automatic-message-index.png"), fullPage: true, animations: "disabled" });
  } finally { release(); }
});

for (const hide of [false, true]) test(`unfinished overview resumes without another rail click after ${hide ? "hiding the conversation" : "closing the picker"}`, async ({ page, request }) => {
  await control(request, "reset", { smoothHistory: 120 });
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch(), data = await response.json();
    data.events.scanBefore = data.events.oldestCursor ?? 1;
    data.users.hasEarlier = true;
    await route.fulfill({ response, json: data });
  });
  let reads = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/user-overview?**", async route => {
    const count = ++reads, response = await route.fetch(), data = await response.json();
    if (count === 2) await held;
    await route.fulfill({ response, json: { ...data, ...(count > 2 ? {} : { window: undefined }), complete: count > 2, scannedThrough: count } });
  });
  try {
    await login(page);
    await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
    if (hide) {
      await openMachine(page, MACHINE);
      await expect(page.locator("#events")).toBeHidden();
      release();
      const paused = reads;
      await page.waitForTimeout(500);
      expect(reads).toBe(paused);
      await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    } else {
      await page.getByRole("slider", { name: "Conversation overview", exact: true }).press("Enter");
      await expect(page.locator("#user-index-panel")).toBeVisible();
      await page.locator("#user-index-close").click();
      release();
    }
    await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "120");
    await expect.poll(() => page.locator(".overview-marker").count()).toBeGreaterThan(1);
    await expect(page.locator("#user-index-panel")).toBeHidden();
  } finally { release(); }
});

test("older pages without visible events still advance their scan boundary", async ({ page }) => {
  let highWatermark = 0, historyEpoch;
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch(), data = await response.json();
    historyEpoch = data.historyEpoch;
    for (const item of data.events.events) item.sequence += 10000;
    for (const item of data.users.messages) item.sequence += 10000;
    highWatermark = data.highWatermark + 10000;
    data.highWatermark = highWatermark;
    for (const part of [data.events, data.users]) {
      part.cursor += 10000; part.highWatermark = highWatermark;
      if (part.oldestCursor !== null) part.oldestCursor += 10000;
    }
    data.events.scanBefore = 100;
    data.events.hasEarlier = true;
    await route.fulfill({ response, json: data });
  });
  const boundaries = [];
  await page.route("**/events?**", async route => {
    const before = Number(new URL(route.request().url()).searchParams.get("before"));
    if (!before) return route.continue();
    boundaries.push(before);
    await route.fulfill({ json: {
      historyEpoch, events: [], cursor: 0, oldestCursor: null,
      highWatermark, hasMore: false, hasEarlier: before > 50, scanBefore: before > 50 ? 50 : 1,
    } });
  });
  await page.route("**/sync?**", async route => {
    const response = await route.fetch(), data = await response.json();
    data.highWatermark = highWatermark;
    for (const part of [data.events, data.users]) { part.highWatermark = highWatermark; part.cursor = highWatermark; }
    await route.fulfill({ response, json: data });
  });
  await login(page);
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect.poll(() => boundaries).toEqual([100, 50]);
  await expect(page.locator("#history-source-notice")).toBeHidden();
});

test("history failures back off without alternating loading states and manual retry remains immediate", async ({ page, request }) => {
  let reads = 0, recover = false;
  await page.route("**/bootstrap?**", route => {
    reads++;
    return recover ? route.continue() : route.fulfill({ status: 504, json: {
      code: "history_unavailable", error: "Synthetic history timeout",
    } });
  });
  await login(page);
  await expect(page.locator("#history-source-notice")).toContainText("Synthetic history timeout");
  for (let i = 0; i < 4; i++) await control(request, "events", { prefix: `Background activity ${i}` });
  expect(reads).toBe(1);
  await expect(page.locator("#history-source-notice")).toContainText("Synthetic history timeout");
  await expect(page.locator("#history-loading")).toBeHidden();
  recover = true;
  await page.locator("#history-source-retry").click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-source-notice")).toBeHidden();
  expect(reads).toBe(2);
});

test("an initially invisible tail still seeds live history for returning from an older jump", async ({ page }) => {
  let epoch;
  const reads = [];
  const event = (id, sequence, type, content) => ({ sequence, event: {
    id, sessionId: PAYMENTS, generation: `native:${epoch}`, timestamp: "2026-11-07T18:20:00.000Z", type, data: { content },
  } });
  const user = (id, sequence, ordinal, preview) => ({
    id, sequence, ordinal, sessionId: PAYMENTS, generation: `native:${epoch}`, timestamp: "2026-11-07T18:20:00.000Z", preview,
  });
  const recent = () => [
    event("recent-question", 100, "user.message", "Recent question"),
    ...Array.from({ length: 79 }, (_, index) => event(`recent-answer-${index}`, 101 + index, "assistant.message",
      `Recent answer ${index}. ${"Recorded public explanation. ".repeat(20)}`)),
  ];
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch(), data = await response.json();
    epoch = data.historyEpoch;
    data.highWatermark = 1000;
    data.events = { events: [], cursor: 1000, oldestCursor: null, hasEarlier: true, hasMore: false, highWatermark: 1000, scanBefore: 500 };
    data.users = { messages: [], cursor: 1000, oldestCursor: null, hasEarlier: true, hasMore: false, highWatermark: 1000, scanBefore: 500 };
    await route.fulfill({ response, json: data });
  });
  await page.route("**/events?**", route => {
    const params = new URL(route.request().url()).searchParams;
    const before = params.get("before"), after = params.get("after");
    reads.push(before ? `before:${before}` : `after:${after}`);
    const older = after === "0" || before === "100";
    const events = older ? [event("old-question", 1, "user.message", "Old question"), event("old-answer", 2, "assistant.message", "Old answer")] : recent();
    return route.fulfill({ json: {
      historyEpoch: epoch, events, cursor: events.at(-1).sequence, oldestCursor: events[0].sequence,
      hasEarlier: !older, hasMore: older && !before, highWatermark: 1000, scanBefore: events[0].sequence,
    } });
  });
  await page.route("**/sync?**", route => route.fulfill({ json: {
    historyEpoch: epoch, highWatermark: 1000,
    events: { events: [], cursor: 1000, oldestCursor: null, hasEarlier: true, hasMore: false, highWatermark: 1000 },
    users: { messages: [], cursor: 1000, oldestCursor: null, hasEarlier: true, hasMore: false, highWatermark: 1000 },
  } }));
  await page.route("**/user-overview?**", route => route.fulfill({ json: {
    historyEpoch: epoch, total: 2, highWatermark: 1000, complete: true,
    samples: [user("old-question", 1, 1, "Old question"), user("recent-question", 100, 2, "Recent question")],
  } }));
  await page.route("**/user-window?**", route => route.fulfill({ json: {
    historyEpoch: epoch, total: 2, matched: 2, offset: 0, highWatermark: 1000, hasMore: false, complete: true,
    entries: [user("old-question", 1, 1, "Old question"), user("recent-question", 100, 2, "Recent question")],
  } }));
  await login(page);
  await expect(page.locator("#events")).toContainText("Recent answer");
  await openUserIndex(page);
  await page.getByRole("button", { name: /^Jump to user message: Old question / }).click();
  await expect.poll(() => reads.includes("after:2")).toBe(true);
  await expect(page.locator("#events")).toContainText("Recent answer");
  await expect(page.locator("#history-source-notice")).toBeHidden();
});

test("the 80-event first page keeps the reading anchor and composer stable when older history arrives", async ({ page, request }, info) => {
  await control(request, "reset", { smoothHistory: 2500, longMessages: true });
  let release, pageLimit;
  const reads = [];
  await page.route("**/events?**", async route => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("before") || release) return route.continue();
    pageLimit = Number(params.get("limit"));
    reads.push(pageLimit);
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await login(page);
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", "80");
    await page.evaluate(() => document.fonts.ready);
    await page.locator("#message").fill("Preserve this draft and reading position.");
    await page.locator("#events").hover();
    await page.mouse.wheel(0, -1);
    await page.waitForTimeout(200);
    expect(reads, "A slight upward scroll must not immediately download another page").toEqual([]);
    await page.locator("#events").evaluate(element => { element.scrollTop = element.clientHeight * 1.5 - element.scrollHeight; });
    await expect.poll(() => typeof release).toBe("function");
    expect(pageLimit).toBe(80);
    await page.waitForTimeout(200);
    const before = await page.locator("#events").evaluate(element => {
      const top = element.getBoundingClientRect().top;
      const row = [...element.querySelectorAll("[data-entry-key]")].find(node => node.getBoundingClientRect().bottom > top + 1);
      return { key: row.dataset.entryKey, top: row.getBoundingClientRect().top,
        composer: document.getElementById("message-form").getBoundingClientRect().top };
    });
    release();
    await expect(page.locator("#events")).toHaveAttribute("data-buffered-events", String(80 + pageLimit));
    const after = await page.evaluate(key => ({
      top: document.querySelector(`[data-entry-key="${CSS.escape(key)}"]`).getBoundingClientRect().top,
      composer: document.getElementById("message-form").getBoundingClientRect().top,
    }), before.key);
    expect(Math.abs(after.top - before.top)).toBeLessThan(2);
    expect(after.composer).toBe(before.composer);
    await expect(page.locator("#message")).toHaveValue("Preserve this draft and reading position.");
    await page.screenshot({ path: info.outputPath("bounded-history-reading.png"), fullPage: true, animations: "disabled" });
  } finally { release?.(); }
});

for (const width of [1440, 390]) test(`dense short pages fill the viewport with read-ahead at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  // Multi-turn tool runs can fill three screens; a single 3,000-tool run folds to one row.
  await control(request, "reset", { large: 6000 });
  const limits = [];
  page.on("request", item => {
    const url = new URL(item.url());
    if (url.pathname.endsWith("/events") && url.searchParams.has("before")) limits.push(Number(url.searchParams.get("limit")));
  });
  await login(page);
  const viewport = page.locator("#events");
  await expect.poll(() => viewport.evaluate(element => element.scrollHeight / element.clientHeight)).toBeGreaterThanOrEqual(3);
  await expect(viewport).toHaveAttribute("aria-busy", "false");
  expect(limits.length).toBeGreaterThan(0);
  expect(limits.length).toBeLessThan(12);
  expect(limits[0]).toBe(500);
  const before = limits.length;
  await viewport.hover();
  await page.mouse.wheel(0, -1);
  await page.waitForTimeout(200);
  expect(limits).toHaveLength(before);
  expect(await viewport.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("filled-dense-history.png"), animations: "disabled" });
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("returning to an empty cached native tail resumes the unfinished scan and fills the conversation", async ({ page, request }) => {
  let epoch, release;
  const held = new Promise(resolve => { release = resolve; }), boundaries = [];
  const empty = () => ({ events: [], cursor: 2000, oldestCursor: null, hasEarlier: true, hasMore: false, highWatermark: 2000, scanBefore: 900 });
  await page.route(`**/api/sessions/${encodeURIComponent(PAYMENTS)}/bootstrap?**`, async route => {
    const response = await route.fetch(), data = await response.json();
    epoch = data.historyEpoch;
    data.highWatermark = 2000;
    data.events = empty();
    data.users = { messages: [], cursor: 2000, oldestCursor: null, hasEarlier: true, hasMore: false, highWatermark: 2000 };
    await route.fulfill({ response, json: data });
  });
  await page.route(`**/api/sessions/${encodeURIComponent(PAYMENTS)}/sync?**`, route => route.fulfill({ json: {
    historyEpoch: epoch, highWatermark: 2000, events: empty(),
    users: { messages: [], cursor: 2000, oldestCursor: null, hasEarlier: true, hasMore: false, highWatermark: 2000 },
  } }));
  await page.route(`**/api/sessions/${encodeURIComponent(PAYMENTS)}/events?**`, async route => {
    boundaries.push(Number(new URL(route.request().url()).searchParams.get("before")));
    if (boundaries.length === 1) await held;
    await route.fulfill({ json: { historyEpoch: epoch, events: [{ sequence: 700, event: {
      id: "recovered-cache-tail", sessionId: PAYMENTS, generation: `native:${epoch}`,
      timestamp: "2026-11-18T06:00:00.000Z", type: "assistant.message", data: { content: "Recovered readable native history" },
    } }], cursor: 700, oldestCursor: 700, hasEarlier: false, hasMore: false, highWatermark: 2000, scanBefore: 1 } });
  });
  try {
    await login(page);
    await expect.poll(() => boundaries).toEqual([900]);
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await expect(page.locator("#events")).toContainText("Documentation build");
    release();
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toContainText("Recovered readable native history");
    expect(boundaries).toEqual([900, 900]);
    expect((await control(request, "commands")).commands).toEqual([]);
  } finally { release(); }
});
