import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, MACHINE, OTHER_MACHINE, PAYMENTS, REVIEW, MACHINE_HOSTNAME, OTHER_MACHINE_HOSTNAME } from "./fixtures.mjs";
import { openWorkspaceControls } from "./panels.mjs";

const EMPTY_MACHINE = "33333333-3333-4333-8333-333333333333";
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}

test.beforeEach(async ({ request }) => { await control(request, "reset", { duplicateSources: true }); });

for (const width of [1920, 900, 390, 320]) {
  test.describe(`global machine inventory at ${width}px`, () => {
    test.use({ viewport: { width, height: 1000 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("whole-page layout and real empty-daemon navigation keep inventory and drafts distinct", async ({ page, request }, info) => {
      await login(page);
      await page.locator("#message").fill("Keep this draft while inspecting empty machines.");
      await page.locator("#input-mode").selectOption("enqueue");
      await page.locator("#machines-tab").click();
      await expect(page.locator("#machine-total")).toHaveText("2 total, 2 online");
      await control(request, "machine", { id: EMPTY_MACHINE, hostname: "build-runner", connected: true });
      await expect(page.locator(".machine-row")).toHaveCount(3);
      await expect(page.locator("#machine-total")).toHaveText("3 total, 3 online");
      const row = page.locator(`.machine-row[data-machine-id="${EMPTY_MACHINE}"]`);
      await expect(row.locator(".machine-name")).toHaveText("build-runner");
      await expect(row.locator(".machine-count")).toHaveText("0");
      await expect(row.locator(".machine-status")).toHaveText("Online");
      await expect(row.locator(".machine-contact time")).toHaveAttribute("datetime", /T/);
      await expect(page.locator(`.machine-row[data-machine-id="${MACHINE}"] .machine-count`)).toHaveText("3");
      const bounds = await page.evaluate(() => {
        const panel = document.querySelector("#machines-page").getBoundingClientRect();
        const content = document.querySelector(".machines-content").getBoundingClientRect();
        const table = document.querySelector(".machines-table").getBoundingClientRect();
        const toolbar = document.querySelector(".machine-toolbar").getBoundingClientRect();
        return { viewport: innerWidth, panel: panel.width, left: content.left, right: innerWidth - content.right,
          table: { left: table.left, width: table.width }, toolbar: { left: toolbar.left, width: toolbar.width },
          overflow: document.documentElement.scrollWidth > innerWidth };
      });
      expect(bounds.panel).toBe(width);
      expect(Math.abs(bounds.left - bounds.right)).toBeLessThanOrEqual(1);
      expect(bounds.table).toEqual(bounds.toolbar);
      expect(bounds.overflow).toBe(false);
      if (width > 1360) expect(bounds.left).toBeGreaterThan(20);
      await page.screenshot({ path: info.outputPath("machine-global-light.png"), fullPage: true });
      await page.locator("#machine-search").fill("BUILD-runner");
      await expect(page.locator(".machine-row")).toHaveCount(1);
      await row.locator(".machine-browse").click();
      await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-selected", "true");
      await expect(page.locator("#session-browser")).toBeVisible();
      await expect(page.locator("#machine-filter")).toHaveValue(EMPTY_MACHINE);
      await expect(page.locator("#machine-scope-label")).toContainText("build-runner");
      await expect(page.locator(".session-card")).toHaveCount(0);
      await expect(page.locator("#no-sessions-help")).toContainText("No sessions recorded on this machine.");
      await expect(page.locator("#no-sessions-help")).toContainText("Load the abr extension");
      await expect(page.locator("#message")).toHaveValue("Keep this draft while inspecting empty machines.");
      await expect(page.locator("#input-mode")).toHaveValue("enqueue");
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
      await page.screenshot({ path: info.outputPath("empty-machine-sessions.png"), fullPage: true });
      await page.locator("#machines-tab").click();
      await control(request, "machine", { id: EMPTY_MACHINE, connected: false });
      await expect(row.locator(".machine-status")).toHaveText("Offline");
      await expect(row.locator(".machine-name")).toHaveText("build-runner");
      await expect(page.locator("#machine-total")).toHaveText("3 total, 2 online");
      await page.locator("#machine-status-filter").selectOption("offline");
      await expect(page.locator("#machine-matches")).toHaveText("1 machine");
      await page.locator("#machine-refresh").click();
      await expect(row.locator(".machine-count")).toHaveText("0");
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await page.locator("#toast").waitFor({ state: "hidden" });
      await page.screenshot({ path: info.outputPath("empty-machine-offline-dark.png"), fullPage: true });
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });
  });
}

test("daemon connectivity stays online after its last session disconnects; identity updates reach scopes", async ({ page, request }) => {
  await login(page);
  await page.locator("#machines-tab").click();
  const row = page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"]`);
  await expect(row.locator(".machine-name")).toHaveText(OTHER_MACHINE_HOSTNAME);
  await expect(row.locator(".machine-session-detail")).toHaveText("1 connected");
  await control(request, "session", { id: REVIEW, patch: { connected: false } });
  await expect(row.locator(".machine-session-detail")).toHaveText("0 connected");
  await expect(row.locator(".machine-status")).toHaveText("Online");
  await page.locator("#machine-search").fill(OTHER_MACHINE_HOSTNAME);
  await page.locator("#machine-status-filter").selectOption("online");
  await expect(page.locator(".machine-row")).toHaveCount(1);
  await row.locator(".machine-browse").click();
  await expect(page.locator(".session-card")).toHaveCount(2);
  await expect(page.locator(".session-card .card-status")).toHaveText(["Offline", "Offline"]);
  await control(request, "machine", { id: OTHER_MACHINE, hostname: "renamed-review-node", connected: true });
  await expect(page.locator("#machine-scope-label")).toContainText("renamed-review-node");
  await expect(page.locator(`#machine-filter option[value="${OTHER_MACHINE}"]`)).toContainText("renamed-review-node");
  await page.locator("#inspector-toggle").click();
  await expect(page.locator("#target-machine")).toContainText(MACHINE_HOSTNAME);
  await expect(page.locator("#target-machine")).toHaveAttribute("title", MACHINE);
});

test("old daemons have explicit missing names and machine inventory does not accept inconsistent responses", async ({ page, request }) => {
  await control(request, "machine", { id: EMPTY_MACHINE, connected: true });
  await login(page);
  await page.locator("#machines-tab").click();
  const row = page.locator(`.machine-row[data-machine-id="${EMPTY_MACHINE}"]`);
  await expect(row.locator(".machine-name")).toHaveText("Unnamed machine");
  await expect(row.locator(".machine-status")).toHaveText("Online");
  await page.locator("#sessions-tab").click();
  await page.locator("#message").fill("Preserve draft on invalid inventory.");
  await page.route("**/api/sessions", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.machines = data.machines.filter((machine) => machine.id !== MACHINE);
    await route.fulfill({ response, json: data });
  });
  await page.locator("#machines-tab").click();
  await page.locator("#machine-refresh").click();
  await expect(page.locator("#connection-notice")).toContainText("incompatible response");
  await expect(page.locator("#message")).toHaveValue("Preserve draft on invalid inventory.");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await page.unroute("**/api/sessions");
});
