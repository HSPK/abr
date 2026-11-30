import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";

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
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
async function select(page, id, mobile = false) {
  if (mobile) await page.locator("#sessions-tab").click();
  await page.locator(`.session-card[data-session-id="${id}"]`).click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) {
  for (const metadataOnly of [false, true]) {
    test(`online empty history invites a first message after recovery at ${width}px (${metadataOnly ? "startup metadata" : "no events"})`, async ({ page, request }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await control(request, "reset", { history: 1 });
      if (metadataOnly) await control(request, "events", { id: DOCS, type: "session.model_change", data: { newModel: "fixture-model" } });
      await control(request, "session", { id: DOCS, patch: { connected: true, activity: "unknown" } });
      await page.goto("/");
      await page.locator("#token").fill(TEST_TOKEN);
      await page.locator("#connect").click();
      await expandSessionProjects(page);
      const card = page.locator(`.session-card[data-session-id="${DOCS}"]`);
      await expect(card.locator(".session-indicator")).toHaveAttribute("data-state", "idle");
      await card.click();
      await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
      await expect(page.locator("#history-source-notice")).toBeHidden();
      await expect(page.locator("#events")).toHaveText("");
      await expect(page.locator("#history-empty")).toHaveText("");
      await expect(page.locator(".history-first-message")).toBeVisible();
      await expect(page.locator(".history-first-message")).toHaveText("Send a message to start");
      await expect(page.locator("#message")).toBeEnabled();

      await control(request, "native-history", { id: DOCS, unavailable: true });
      await expect(page.locator("#history-state")).toContainText("History unavailable");
      await expect(page.locator(".history-first-message")).toBeHidden();
      await control(request, "native-history", { id: DOCS, unavailable: false, notify: false });
      await page.getByRole("button", { name: "Reload", exact: true }).click();
      await expect(page.locator("#history-source-notice")).toBeHidden();
      await expect(page.locator("#history-empty")).toHaveText("");
      await expect(page.locator("#events")).toHaveText("");
      await expect(page.locator(".history-first-message")).toBeVisible();

      await control(request, "native-history", { id: DOCS, unavailable: true });
      await expect(page.locator("#history-state")).toContainText("History unavailable");
      await control(request, "native-history", { id: DOCS, unavailable: false });
      await expect(page.locator("#history-source-notice")).toBeHidden();
      await expect(page.locator("#history-empty")).toHaveText("");
      await expect(page.locator(".history-first-message")).toBeVisible();
      await page.screenshot({ path: info.outputPath("empty-session-ready.png"), animations: "disabled" });

      await page.locator("#message").fill("First instruction for this empty session");
      await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
      await page.locator("#message").press("Enter");
      await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
      await expect(page.locator(".history-first-message")).toBeHidden();
      const [command] = (await control(request, "commands")).commands;
      expect(command.sessionId).toBe(DOCS);
      expect(command.generation).toBe("generation-1");
    });
  }
}

for (const width of [1440, 390]) {
  test.describe(`native history availability at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("offline and missing-directory states share one centered region and readable history stays unobstructed", async ({ page, request }, info) => {
      await control(request, "session", { id: DOCS, patch: { connected: false } });
      await control(request, "native-history", { id: DOCS, unavailable: true, reason: "Copilot session directory is missing" });
      await login(page);
      await select(page, DOCS, width <= 820);
      const state = page.getByRole("region", { name: "Conversation status", exact: true });
      await expect(state).toContainText("History unavailable");
      await expect(state).not.toContainText("Session offline.");
      await expect(state.getByRole("button", { name: "Reload", exact: true })).toBeVisible();
      await expect(page.locator("#history-empty")).toBeHidden();
      const offset = await state.evaluate(element => {
        const status = element.getBoundingClientRect(), viewport = document.querySelector("#conversation-view").getBoundingClientRect();
        return { x: Math.abs(status.x + status.width / 2 - viewport.x - viewport.width / 2),
          y: Math.abs(status.y + status.height / 2 - viewport.y - viewport.height / 2) };
      });
      expect(offset.x).toBeLessThan(1);
      expect(offset.y).toBeLessThan(1);
      await page.screenshot({ path: info.outputPath("offline-missing-centered.png"), animations: "disabled" });
      await control(request, "native-history", { id: DOCS, unavailable: false, notify: false });
      await state.getByRole("button", { name: "Reload", exact: true }).click();
      await expect(page.locator("#events")).toContainText("Documentation build is complete");
      await expect(state).toBeHidden();
      await page.locator("#message").fill("An offline draft, not a delivered message.");
      await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });

    test("unavailable history keeps the healthy workspace and loaded messages, with an explicit retry", async ({ page, request }, info) => {
      await login(page);
      await page.locator("#message").fill("Keep the current draft independently of history.");
      await page.locator("#input-mode").click();
      await control(request, "native-history", { unavailable: true });
      await expect(page.locator("#history-status-retry")).toBeVisible();
      await expect(page.locator("#history-status-retry")).toHaveAttribute("aria-label", "Reload");
      await expect(page.locator("#history-status-retry")).toHaveAttribute("title", "Reload");
      await expect(page.locator("#history-state")).toBeHidden();
      await expect(page.locator("#events")).toContainText("Retry strategy");
      await expect(page.locator("#connection-notice")).toBeHidden();
      await expect(page.locator("#connection-status")).toHaveClass("connection-dot connected");
      await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
      await expect(page.locator("#message")).toHaveValue("Keep the current draft independently of history.");
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("native-history-unavailable.png"), fullPage: true });
      await control(request, "native-history", { unavailable: false, notify: false });
      await page.locator("#history-status-retry").click();
      await expect(page.locator("#history-source-notice")).toBeHidden();
      await expect(page.locator("#events")).toContainText("Retry strategy");
      await expect(page.locator("#message")).toHaveValue("Keep the current draft independently of history.");
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });

    test("an unavailable initial source does not become empty success or an endless loading state", async ({ page, request }, info) => {
      await control(request, "native-history", { id: DOCS, unavailable: true });
      await login(page);
      await page.locator("#message").fill("Keep Payments draft.");
      await select(page, DOCS, width <= 820);
      await expect(page.locator("#history-source-notice")).toContainText("unavailable");
      await expect(page.locator("#history-empty")).toHaveText("Copilot history unavailable.");
      await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
      await expect(page.locator("#connection-notice")).toBeHidden();
      await page.locator("#message").fill("Docs remains a valid command target.");
      await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
      await page.screenshot({ path: info.outputPath("native-source-empty-unavailable.png"), fullPage: true });
      await select(page, PAYMENTS, width <= 820);
      await expect(page.locator("#history-source-notice")).toBeHidden();
      await expect(page.locator("#events")).toContainText("Retry strategy");
      await expect(page.locator("#message")).toHaveValue("Keep Payments draft.");
    });

    test("rewritten native history replaces cursors, details and caches without retargeting a draft", async ({ page, request }, info) => {
      await login(page);
      await page.locator("#message").fill("Keep draft through a native rewrite.");
      await page.locator("#input-mode").click();
      await page.locator(".tool-call .tool-badge").first().click();
      await expect(page.locator("#tool-dialog")).toBeVisible();
      const epochs = new Set();
      page.on("request", request => {
        const epoch = new URL(request.url()).searchParams.get("historyEpoch");
        if (epoch) epochs.add(epoch);
      });
      let releaseReload, reloadEntered = false;
      const reload = new Promise(resolve => { releaseReload = resolve; });
      await page.route("**/api/sessions/**/bootstrap?*", async route => {
        if (!new URL(route.request().url()).pathname.includes("payments")) return route.continue();
        reloadEntered = true; await reload; await route.continue();
      });
      await control(request, "native-history", { replace: true });
      await expect.poll(() => reloadEntered).toBe(true);
      await expect(page.locator("#tool-dialog")).toBeHidden();
      await expect(page.locator("#events")).toContainText("Retry strategy");
      await expect(page.locator("#history-source-notice")).toBeHidden();
      await expect(page.locator("#history-syncing")).toBeVisible();
      releaseReload();
      await expect(page.locator("#events")).toContainText("Reply from rewritten native history");
      await expect(page.locator("#events")).not.toContainText("Retry strategy");
      await expect(page.locator(".overview-marker")).toHaveCount(1);
      await expect(page.locator("#history-source-notice")).toBeHidden();
      await expect(page.locator("#generation-notice")).toBeHidden();
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
      await expect(page.locator("#message")).toHaveValue("Keep draft through a native rewrite.");
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      expect(epochs.size).toBeGreaterThan(0);
      await page.screenshot({ path: info.outputPath("native-source-rewritten.png"), fullPage: true });
      expect((await control(request, "commands")).commands).toHaveLength(0);
      releaseReload();
    });
  });
}

test("a late source failure cannot replace the newly selected session's state", async ({ page }) => {
  await login(page);
  let release, entered;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  await page.route(`**/api/sessions/${encodeURIComponent(DOCS)}/**`, async route => {
    entered();
    await held;
    await route.fulfill({ status: 409, json: { code: "history_unavailable", error: "Old source is unavailable." } });
  });
  await select(page, DOCS);
  await started;
  await select(page, PAYMENTS);
  release();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-source-notice")).toBeHidden();
  await expect(page.locator("#connection-notice")).toBeHidden();
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
});

test("the first native epoch replaces an already-loaded legacy transcript instead of mixing sequence spaces", async ({ page, request }) => {
  let legacy = true;
  await page.route("**/api/sessions/**", async route => {
    const response = await route.fetch();
    if (!response.ok() || !/\/(?:bootstrap|events|user-messages|user-overview|user-window|sync)$/.test(new URL(route.request().url()).pathname)) {
      await route.fulfill({ response });
      return;
    }
    const data = await response.json();
    if (legacy) {
      delete data.historyEpoch;
      if (data.events && !Array.isArray(data.events)) delete data.events.historyEpoch;
      if (data.users) delete data.users.historyEpoch;
    }
    await route.fulfill({ response, json: data });
  });
  await login(page);
  await page.locator("#message").fill("Keep draft during native-first cutover.");
  legacy = false;
  await control(request, "native-history", { replace: true });
  await expect(page.locator("#events")).toContainText("Reply from rewritten native history");
  await expect(page.locator("#events")).not.toContainText("Retry strategy");
  await expect(page.locator(".overview-marker")).toHaveCount(1);
  await expect(page.locator("#message")).toHaveValue("Keep draft during native-first cutover.");
  await expect(page.locator("#generation-notice")).toBeHidden();
});
