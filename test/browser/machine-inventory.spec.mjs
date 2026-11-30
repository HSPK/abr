import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { chooseMachineStatus, openWorkspaceControls, openMachine, refreshWorkspace } from "./panels.mjs";
import { TEST_TOKEN, CONTROL_URL, MACHINE, OTHER_MACHINE, PAYMENTS, MACHINE_HOSTNAME, OTHER_MACHINE_HOSTNAME } from "./fixtures.mjs";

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
  await expandSessionProjects(page);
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
      await page.locator("#input-mode").click();
      await page.locator("#machines-tab").click();
      await expect(page.locator(".machine-row")).toHaveCount(2);
      await expect(page.locator("#machine-total,#machine-matches")).toHaveCount(0);
      await control(request, "machine", { id: EMPTY_MACHINE, hostname: "build-runner", connected: true });
      await expect(page.locator(".machine-row")).toHaveCount(3);
      const row = page.locator(`.machine-row[data-machine-id="${EMPTY_MACHINE}"]`);
      await expect(row.locator(".machine-name")).toHaveText("build-runner");
      await expect(row.locator(".machine-count")).toHaveCount(0);
      await expect(row.locator(".session-indicator")).toHaveAttribute("aria-label", "Online");
      await openMachine(page, EMPTY_MACHINE);
      await expect(page.locator("#machine-overview time")).toHaveAttribute("datetime", /T/);
      await expect(page.locator(".machine-count")).toHaveCount(0);
      const bounds = await page.evaluate(() => {
        const panel = document.querySelector("#machines-page").getBoundingClientRect();
        const detail = document.querySelector(".machine-detail").getBoundingClientRect();
        const nav = document.querySelector("#navigation-rail").getBoundingClientRect();
        const style = getComputedStyle(document.getElementById("app"));
        return { panel: { left: panel.left, right: panel.right },
          expectedLeft: document.documentElement.dataset.compact === "true" ? parseFloat(style.paddingLeft) : nav.right + parseFloat(style.columnGap),
          expectedRight: innerWidth - parseFloat(style.paddingRight),
          detail: { right: detail.right },
          overflow: document.documentElement.scrollWidth > innerWidth };
      });
      expect(bounds.panel.left).toBe(bounds.expectedLeft);
      expect(bounds.panel.right).toBe(bounds.expectedRight);
      expect(bounds.detail.right).toBe(bounds.panel.right);
      expect(bounds.overflow).toBe(false);
      await page.screenshot({ path: info.outputPath("machine-global-light.png"), fullPage: true });
      if (width <= 820) await page.getByRole("button", { name: "Browse machines", exact: true }).click();
      await page.locator("#machine-search").fill("BUILD-runner");
      await expect(page.locator(".machine-row")).toHaveCount(1);
      await openMachine(page, EMPTY_MACHINE);
      await page.getByRole("button", { name: `View sessions on machine ${EMPTY_MACHINE}`, exact: true }).click();
      await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-selected", "true");
      await expect(page.locator("#session-browser")).toBeVisible();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", EMPTY_MACHINE);
      await expect(page.locator("#machine-scope-label")).toContainText("build-runner");
      await expect(page.locator(".session-card")).toHaveCount(0);
      await expect(page.locator("#no-sessions-help")).toContainText("No sessions recorded on this machine.");
      await expect(page.locator("#no-sessions-help")).toContainText("Load the abr extension");
      await expect(page.locator("#message")).toHaveValue("Keep this draft while inspecting empty machines.");
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
      await page.screenshot({ path: info.outputPath("empty-machine-sessions.png"), fullPage: true });
      await page.locator("#machines-tab").click();
      await control(request, "machine", { id: EMPTY_MACHINE, connected: false });
      await expect(row.locator(".session-indicator")).toHaveAttribute("aria-label", "Offline");
      await expect(row.locator(".machine-name")).toHaveText("build-runner");
      await chooseMachineStatus(page, "offline");
      await expect(page.locator(".machine-row")).toHaveCount(1);
      await refreshWorkspace(page);
      await expect(row.locator(".machine-count")).toHaveCount(0);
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
  const archived = `${OTHER_MACHINE}:extension:archive`;
  await control(request, "session", { id: archived, patch: { connected: true } });
  await login(page);
  await page.locator("#machines-tab").click();
  const row = page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"]`);
  await expect(row.locator(".machine-name")).toHaveText(OTHER_MACHINE_HOSTNAME);
  await openMachine(page, OTHER_MACHINE);
  await expect(page.locator("#machine-overview")).toContainText("1 connected");
  await control(request, "session", { id: archived, patch: { connected: false } });
  await expect(page.locator("#machine-overview")).toContainText("0 connected");
  await expect(row.locator(".session-indicator")).toHaveAttribute("aria-label", "Online");
  await page.locator("#machine-search").fill(OTHER_MACHINE_HOSTNAME);
  await chooseMachineStatus(page, "online");
  await expect(page.locator(".machine-row")).toHaveCount(1);
  await page.getByRole("button", { name: `View sessions on machine ${OTHER_MACHINE}`, exact: true }).click();
  await expect(page.locator(".session-card")).toHaveCount(1);
  await expect.poll(() => page.locator(".session-card .session-indicator").evaluateAll(items => items.map(item => item.getAttribute("aria-label")))).toEqual(["Offline"]);
  await control(request, "machine", { id: OTHER_MACHINE, hostname: "renamed-review-node", connected: true });
  await expect(page.locator("#machine-scope-label")).toContainText("renamed-review-node");
  await expect(page.locator("#machine-filter")).toContainText("renamed-review-node");
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#target-machine")).toContainText(MACHINE_HOSTNAME);
  await expect(page.locator("#target-machine")).not.toHaveAttribute("title");
});

test("old daemons have explicit missing names and machine inventory does not accept inconsistent responses", async ({ page, request }) => {
  await control(request, "machine", { id: EMPTY_MACHINE, connected: true });
  await login(page);
  await page.locator("#machines-tab").click();
  const row = page.locator(`.machine-row[data-machine-id="${EMPTY_MACHINE}"]`);
  await expect(row.locator(".machine-name")).toHaveText("Unnamed machine");
  await expect(row.locator(".session-indicator")).toHaveAttribute("aria-label", "Online");
  await page.locator("#sessions-tab").click();
  await page.locator("#message").fill("Preserve draft on invalid inventory.");
  await page.route("**/api/sessions", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.machines = data.machines.filter((machine) => machine.id !== MACHINE);
    await route.fulfill({ response, json: data });
  });
  await page.locator("#machines-tab").click();
  await refreshWorkspace(page);
  await expect(page.locator("#connection-status")).toHaveAttribute("title", /incompatible response/);
  await expect(page.locator("#connection-status")).toHaveClass(/reconnecting/);
  await expect(page.locator("#message")).toHaveValue("Preserve draft on invalid inventory.");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await page.unroute("**/api/sessions");
});
