import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { writeFile } from "node:fs/promises";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";

async function control(request, path, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${path}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function connect(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await expect(page.locator("#app")).toBeVisible();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", /[1-9]/);
}

test("100k events remain virtualized and user indexes stay live across toolbar pages", async ({ page, request }, info) => {
  test.setTimeout(120000);
  const seededAt = Date.now();
  await control(request, "reset", { large: 100000 });
  const seedMs = Date.now() - seededAt;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const openedAt = Date.now();
  await connect(page);
  const openMs = Date.now() - openedAt;
  expect(await page.locator("#events [data-sequence]").count()).toBeLessThanOrEqual(400);
  await expect.poll(async () => Number(await page.locator("#user-message-rail").getAttribute("data-total-users")), { timeout: 20000 }).toBeGreaterThanOrEqual(1000);
  expect(await page.locator(".overview-marker").count()).toBeLessThanOrEqual(48);
  expect(await page.locator(".message-marker").count()).toBeLessThanOrEqual(60);
  const before = await page.locator("#events").evaluate((element) => ({ top: element.scrollTop, count: element.dataset.totalItems }));
  const switchedAt = Date.now();
  await page.locator("#machines-tab").click();
  await expect(page.locator("#machines-page")).toBeVisible();
  const switchMs = Date.now() - switchedAt;
  expect(switchMs).toBeLessThan(2000);
  expect(await page.locator("#events").getAttribute("data-total-items")).toBe(before.count);
  await control(request, "events", { type: "user.message", prefix: "Live user marker" });
  await control(request, "events", { type: "assistant.message", prefix: "Live response while viewing machines" });
  await page.locator("#sessions-tab").click();
  await expect.poll(async () => Number(await page.locator("#user-message-rail").getAttribute("data-total-users"))).toBeGreaterThanOrEqual(1001);
  await expect(page.locator("#events")).toContainText("Live response while viewing machines");
  expect(await page.locator("#events [data-sequence]").count()).toBeLessThanOrEqual(400);
  await expect(page.locator("#previous-user, #next-user, #pause-events, #crypto-warning, #history-window")).toHaveCount(0);
  const frames = await page.evaluate(async () => {
    const durations = [];
    const viewport = document.querySelector("#events");
    let previous = performance.now();
    for (let index = 0; index < 30; index++) {
      viewport.scrollTop = viewport.scrollHeight * (.25 + (index % 5) * .1) - (viewport.scrollHeight - viewport.clientHeight);
      await new Promise(requestAnimationFrame);
      const now = performance.now(); durations.push(now - previous); previous = now;
    }
    return durations.sort((a, b) => a - b);
  });
  const metrics = { dataset: 100000, seedMs, openMs, switchMs, mountedRows: await page.locator("#events [data-sequence]").count(), frameP95Ms: frames[Math.floor(frames.length * .95)] };
  await writeFile(info.outputPath("performance.json"), JSON.stringify(metrics, null, 2));
  await info.attach("performance-metrics", { body: JSON.stringify(metrics, null, 2), contentType: "application/json" });
  expect(openMs).toBeLessThan(3000);
  expect(metrics.frameP95Ms).toBeLessThan(100);
  expect(errors).toEqual([]);
});

test("switching toolbar pages preserves an older reading anchor and background synchronization", async ({ page, request }) => {
  await control(request, "reset", { history: 1200 });
  await connect(page);
  await page.locator("#events").hover();
  await page.mouse.wheel(0, -100000);
  await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-total-items"))).toBeGreaterThanOrEqual(200);
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
  const anchor = await page.locator("#events").evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll("[data-entry-key]")].find((item) => item.getBoundingClientRect().bottom > top);
    return { key: row.dataset.entryKey, offset: row.getBoundingClientRect().top - top };
  });
  await page.locator("#machines-tab").click();
  await control(request, "events", { type: "user.message", prefix: "Live while away" });
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "1");
  const offset = await page.locator(`[data-entry-key="${anchor.key}"]`).evaluate((element) =>
    element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
  expect(Math.abs(offset - anchor.offset)).toBeLessThan(3);
  await expect(page.locator("#events")).not.toContainText("Live while away");
});

test("long public messages hydrate on demand and failed requests remain explicitly retryable", async ({ page, request }) => {
  await control(request, "reset");
  const content = `Public introduction. ${"Long public detail. ".repeat(300)} End of full response.`;
  await control(request, "events", { type: "assistant.message", data: { content, phase: "final" } });
  let detailRequests = 0;
  await page.route("**/events/*", (route) => {
    detailRequests++;
    return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"Temporarily unavailable"}' });
  });
  await connect(page);
  await expect(page.getByRole("button", { name: "Retry message", exact: true })).toBeVisible();
  await page.waitForTimeout(1100);
  expect(detailRequests).toBe(1);
  await page.unroute("**/events/*");
  await page.getByRole("button", { name: "Retry message", exact: true }).click();
  await expect(page.locator("#events")).toContainText("End of full response.");
  await expect(page.locator(".message-load-note")).toHaveCount(0);
  await expect(page.locator(".message-phase")).toHaveCount(0);
});

test("a delayed tool detail response cannot overwrite a newer lifecycle revision", async ({ page, request }) => {
  await control(request, "reset");
  await control(request, "events", { type: "tool.execution_start", data: {
    toolCallId: "racing-detail", toolName: "view", arguments: '{"path":"src/server.ts"}', detailsCaptured: true,
  } });
  await connect(page);
  let intercepted = false;
  await page.route("**/tool-calls/racing-detail?**", async (route) => {
    if (intercepted) { await route.continue(); return; }
    intercepted = true;
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 1400));
    await route.fulfill({ response });
  });
  const tool = page.locator('.tool-call[data-tool-call-id="racing-detail"]');
  await tool.locator(".tool-badge").click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect.poll(() => intercepted).toBe(true);
  await control(request, "events", { type: "tool.execution_complete", data: {
    toolCallId: "racing-detail", success: true, output: "Latest completed output.", detailsCaptured: true,
  } });
  await expect(tool).toHaveAttribute("data-tool-status", "Completed");
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("Latest completed output.");
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await expect(tool).toHaveCount(1);
});

test("terminal viewing reads current output without replaying snapshot history", async ({ page, request }) => {
  const { sessions } = await control(request, "reset");
  const terminal = sessions.find((session) => session.adapter === "herdr");
  expect(terminal).toBeTruthy();
  await page.route("**/terminal?**", (route) => route.fulfill({ json: {
    sessionId: terminal.id, generation: terminal.generation, capturedAt: new Date().toISOString(),
    content: "Terminal output remains readable.", truncated: false,
  } }));
  await connect(page);
  await page.locator(`.session-card[data-session-id="${terminal.id}"]`).click();
  await expect(page.locator(".terminal-content")).toContainText("Terminal output remains readable.");
  await expect(page.locator("#conversation-view")).toBeHidden();
});

test("a live window that reaches its memory limit can still page back to original history", async ({ page, request }) => {
  test.setTimeout(60000);
  await control(request, "reset");
  await connect(page);
  await control(request, "events", { count: 10150, prefix: "Continuous message" });
  await expect(page.locator("#events")).toContainText("Continuous message 10149", { timeout: 45000 });
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", "10000");
  for (let pageNumber = 0; pageNumber < 3; pageNumber++) {
    await page.locator("#events").hover();
    await page.mouse.wheel(0, -1000000);
    await expect(page.locator("#history-progress")).toBeHidden();
    await page.waitForTimeout(180);
  }
  await page.locator("#events").hover();
  await page.mouse.wheel(0, -1000000);
  await expect(page.locator("#events")).toContainText("Review the payment retry implementation");
  expect(await page.locator("#events [data-sequence]").count()).toBeLessThanOrEqual(100);
});
