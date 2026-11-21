import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, DOCS, MACHINE, expandBoardProjects } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function openBoard(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
}
const panel = page => page.locator(`.board-panel[data-session-id="${DOCS}"]`);
const log = page => panel(page).getByRole("log");
const spinners = page => panel(page).locator(".history-loading:visible, .history-syncing:visible");

test("panels read history without a websocket and keep catching up read-only until live updates reconnect", async ({ page, request }) => {
  await control(request, "reset");
  let live = false;
  const sockets = [];
  await page.routeWebSocket("**/bridge/browser", socket => {
    if (live) socket.connectToServer();
    else sockets.push(socket);
  });
  const reads = [];
  page.on("request", item => {
    if (item.url().includes(encodeURIComponent(DOCS)) && /\/(?:bootstrap|sync)\?/.test(item.url())) reads.push(item);
  });
  await openBoard(page);
  await expect(log(page)).toContainText("Documentation build is complete");
  await expect(panel(page)).not.toContainText("Live updates reconnecting");
  await expect(spinners(page)).toHaveCount(0);
  await control(request, "events", { id: DOCS, prefix: "Written while push is unavailable" });
  await expect(log(page)).toContainText("Written while push is unavailable");
  expect(reads.length).toBeGreaterThan(1);
  expect(reads.length).toBeLessThan(8);
  expect(reads.every(item => item.method() === "GET")).toBe(true);
  live = true;
  for (const socket of sockets) socket.close();
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await expect(panel(page)).not.toContainText("Live updates reconnecting");
  await control(request, "events", { id: DOCS, prefix: "Push restored" });
  await expect(log(page)).toContainText("Push restored");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 320]) test(`initially offline panels have one centered state without a perpetual loader at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset");
  await control(request, "machine", { id: MACHINE, connected: false });
  await openBoard(page);
  const empty = panel(page).locator(".panel-empty");
  await expect(empty).toContainText("Machine offline");
  await expect(empty).not.toContainText("Loading");
  await expect(spinners(page)).toHaveCount(0);
  await expect(log(page)).toHaveAttribute("aria-busy", "false");
  await expect(panel(page).locator(".panel-history-bar")).toHaveCount(0);
  await page.locator("#boards-tab").hover();
  await expect(panel(page).locator("header").getByRole("button", { name: "Refresh history" })).toHaveCount(0);
  const geometry = await empty.evaluate(element => {
    const text = element.firstElementChild.getBoundingClientRect(), box = element.parentElement.getBoundingClientRect();
    return { center: Math.abs((text.top + text.bottom) / 2 - (box.top + box.bottom) / 2), overflows: element.scrollWidth > element.clientWidth };
  });
  expect(geometry.center).toBeLessThan(3);
  expect(geometry.overflows).toBe(false);
  await page.screenshot({ path: info.outputPath("offline-board.png"), animations: "disabled" });
  await control(request, "machine", { id: MACHINE, connected: true });
  await expect(log(page)).toContainText("Documentation build is complete");
  await expect(empty).toBeHidden();
  await expect(spinners(page)).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("failed initial history reads leave loading, report a retryable error and recover without sending", async ({ page, request }) => {
  await control(request, "reset");
  let reads = 0, fail = true;
  await page.route("**/api/sessions/*/bootstrap?*", async route => {
    if (!route.request().url().includes(encodeURIComponent(DOCS))) return route.continue();
    reads++;
    if (fail) await route.fulfill({ status: 503, json: { error: "History RPC timeout" } });
    else await route.continue();
  });
  await openBoard(page);
  await expect(panel(page).locator(".panel-empty")).toContainText("History unavailable");
  await expect(spinners(page)).toHaveCount(0);
  await expect(log(page)).toHaveAttribute("aria-busy", "false");
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThan(4);
  fail = false;
  await expect(log(page)).toContainText("Documentation build is complete");
  await expect(panel(page).locator(".panel-empty")).toBeHidden();
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
