import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, REVIEW } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
}
const view = (request, content) => ({
  sessionId: decodeURIComponent(new URL(request.url()).pathname.split("/")[3]),
  generation: new URL(request.url()).searchParams.get("generation"),
  content, capturedAt: new Date().toISOString(), truncated: false,
});
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("the server relays live reads without creating history or command receipts", async ({ page, request }) => {
  await control(request, "terminal", { id: REVIEW, content: "Live RPC terminal output" });
  await login(page);
  await page.locator(`.session-card[data-session-id="${REVIEW}"]`).click();
  await expect(page.locator("#terminal-content")).toHaveText("Live RPC terminal output");
  await page.locator("#terminal-refresh").click();
  await expect(page.locator("#terminal-view")).toHaveAttribute("aria-busy", "false");
  const state = await control(request, "commands");
  expect(state.terminalReads.length).toBeGreaterThan(0);
  expect(state.commands).toHaveLength(0);
  const history = await page.request.get(`/api/sessions/${encodeURIComponent(REVIEW)}/events?tail=true`);
  expect(history.ok()).toBe(true);
  expect((await history.json()).events).toHaveLength(0);
});

test("terminal content is fetched only while its live view is selected and visible", async ({ page, request }) => {
  let reads = 0;
  const historyReads = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (decodeURIComponent(url.pathname).includes(REVIEW) && /\/(events|sync|user-messages)$/.test(url.pathname)) historyReads.push(url.href);
  });
  await page.route("**/terminal?**", (route) => route.fulfill({ json: view(route.request(), `Live terminal ${++reads}`) }));
  await login(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  expect(reads).toBe(0);
  await page.locator(`.session-card[data-session-id="${REVIEW}"]`).click();
  await expect(page.locator("#terminal-content")).toHaveText("Live terminal 1");
  await expect(page.locator("#conversation-view")).toBeHidden();
  await expect.poll(() => reads).toBeGreaterThan(1);
  expect(historyReads).toHaveLength(0);
  await page.locator("#machines-tab").click();
  const paused = reads;
  await page.waitForTimeout(2300);
  expect(reads).toBe(paused);
  await page.locator("#sessions-tab").click();
  await expect.poll(() => reads).toBeGreaterThan(paused);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const hidden = reads;
  await page.waitForTimeout(2300);
  expect(reads).toBe(hidden);
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => reads).toBeGreaterThan(hidden);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("late terminal data cannot replace another session or survive sign-out", async ({ page }) => {
  let release;
  await page.route("**/terminal?**", async (route) => {
    const response = view(route.request(), "Delayed terminal data");
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ json: response });
  });
  try {
    await login(page);
    await page.locator(`.session-card[data-session-id="${REVIEW}"]`).click();
    await expect.poll(() => typeof release).toBe("function");
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toContainText("Retry strategy");
    release(); release = undefined;
    await page.waitForTimeout(100);
    await expect(page.locator("#terminal-view")).toBeHidden();
    await expect(page.locator("#terminal-content")).toBeEmpty();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.locator("#auth-screen")).toBeVisible();
    await expect(page.locator("#terminal-content")).toBeEmpty();
  } finally { release?.(); }
});

test("generation changes invalidate live terminal content and require explicit confirmation", async ({ page, request }) => {
  const generations = [];
  await page.route("**/terminal?**", (route) => {
    const response = view(route.request(), "Current terminal view");
    generations.push(response.generation);
    return route.fulfill({ json: response });
  });
  await login(page);
  await page.locator(`.session-card[data-session-id="${REVIEW}"]`).click();
  await expect(page.locator("#terminal-content")).toHaveText("Current terminal view");
  await control(request, "session", { id: REVIEW, patch: { generation: "generation-2" } });
  await expect(page.locator("#generation-notice")).toBeVisible();
  await expect(page.locator("#terminal-content")).toBeEmpty();
  await expect(page.locator("#terminal-refresh")).toBeDisabled();
  const count = generations.length;
  await page.waitForTimeout(2300);
  expect(generations).toHaveLength(count);
  await page.locator("#confirm-generation").click();
  await expect(page.locator("#terminal-content")).toHaveText("Current terminal view");
  expect(generations.at(-1)).toBe("generation-2");
});

test("failed terminal reads are explicit and a manual refresh can recover", async ({ page }) => {
  let reads = 0;
  await page.route("**/terminal?**", (route) => {
    reads++;
    return reads === 1 ? route.fulfill({ status: 403, json: { error: "Read unavailable" } })
      : route.fulfill({ json: { ...view(route.request(), "<b>Plain terminal text</b>"), truncated: true } });
  });
  await login(page);
  await page.locator(`.session-card[data-session-id="${REVIEW}"]`).click();
  await expect(page.locator("#terminal-error")).toBeVisible();
  await expect(page.locator("#terminal-content")).toBeEmpty();
  await page.waitForTimeout(2300);
  expect(reads).toBe(1);
  await page.locator("#terminal-refresh").click();
  await expect(page.locator("#terminal-content")).toHaveText("<b>Plain terminal text</b>");
  await expect(page.locator("#terminal-content b")).toHaveCount(0);
  await expect(page.locator("#terminal-note")).toContainText("truncated");
  await expect(page.locator("#terminal-error")).toBeHidden();
});

test.describe("mobile terminal viewing", () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  test("wide terminal lines scroll inside their own view without overflowing the workspace", async ({ page }, info) => {
    await page.route("**/terminal?**", (route) => route.fulfill({ json: view(route.request(), "Wide terminal line ".repeat(100)) }));
    await login(page);
    await page.locator(`.session-card[data-session-id="${REVIEW}"]`).tap();
    await expect(page.locator("#terminal-content")).toContainText("Wide terminal line");
    const bounds = await page.locator("#terminal-content").evaluate((element) => ({
      overflow: element.scrollWidth > element.clientWidth, height: element.clientHeight,
      documentOverflow: document.documentElement.scrollWidth > innerWidth,
    }));
    expect(bounds.overflow).toBe(true);
    expect(bounds.height).toBeGreaterThan(200);
    expect(bounds.documentOverflow).toBe(false);
    await page.screenshot({ path: info.outputPath("live-terminal-mobile.png") });
  });
});
