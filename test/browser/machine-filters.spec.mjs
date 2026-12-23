import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, OTHER_MACHINE, sessions } from "./fixtures.mjs";
import { openWorkspaceControls, chooseMachineStatus, openMachine, showMachineList, sidebarAction } from "./panels.mjs";

const inventory = /\/api\/sessions(?:\?version=[^/]+)?$/;

const fleet = Array.from({ length: 140 }, (_, index) => {
  const machineId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  return { ...sessions()[0], id: `${machineId}:extension:fleet-${index}`, machineId,
    nativeSessionId: `fleet-${index}`, title: `Archived worker ${index}`, cwd: `/workspace/archive-${index}`, connected: false };
});

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}

async function login(page, select = true) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  if (select) {
    await page.locator("#session-search").fill("Payments API");
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toContainText("Retry strategy");
  }
}

test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390, 320]) {
  test.describe(`machine filtering at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("ID and state filters keep pagination local and the toolbar reachable", async ({ page }, info) => {
      await page.route(inventory, async route => {
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const data = await response.json();
        if (data.unchanged) return route.fulfill({ response });
        await route.fulfill({ response, json: { ...data, sessions: [...data.sessions, ...fleet],
          machines: [...data.machines, ...fleet.map((session) => ({ id: session.machineId, connected: false }))] } });
      });
      const searches = [];
      page.on("request", (request) => {
        if (request.url().includes("/search?") || request.url().includes("000000000139")) searches.push(request.url());
      });
      await login(page);
      await page.locator("#message").fill("Keep this draft while finding a machine.");
      await page.locator("#input-mode").click();
      await showMachineList(page);
      await sidebarAction(page, "machines", "Search machines");
      const query = page.getByRole("searchbox", { name: "Search machines by name or ID", exact: true });
      const status = page.locator("#machine-status-filter");
      await expect(page.locator(".machine-row")).toHaveCount(100);
      await expect(page.locator("#machine-matches,#machine-total")).toHaveCount(0);
      await query.fill("000000000139");
      await expect(page.locator(".machine-row")).toHaveCount(1);
      await expect(page.locator(".machine-row")).toHaveAttribute("data-machine-id", fleet.at(-1).machineId);
      await expect(page.locator("#more-machines")).toBeHidden();
      await page.screenshot({ path: info.outputPath("machine-match-light.png") });
      await chooseMachineStatus(page, "online");
      await expect(page.locator("#no-machines")).toHaveText("No machines match these filters.");
      await expect(page.locator("#clear-machine-search")).toBeVisible();
      await page.screenshot({ path: info.outputPath("machine-empty-light.png") });
      await page.locator("#clear-machine-search").click();
      await expect(query).toHaveValue("");
      await expect(status).toHaveAttribute("data-value", "all");
      await expect(page.locator(".machine-row")).toHaveCount(100);
      await chooseMachineStatus(page, "offline");
      await expect(page.locator(".machine-row")).toHaveCount(100);
      await page.locator("#more-machines").click();
      await expect(page.locator(".machine-row")).toHaveCount(140);
      await expect(page.locator("#more-machines")).toBeHidden();
      await expect(page.getByLabel("Clear machine status filter")).toBeInViewport({ ratio: 1 });
      await sidebarAction(page, "machines", "Search machines");
      await expect(query).toBeFocused();
      await expect(page.locator("#machine-panel .sidebar-toolbar")).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: info.outputPath("machine-sticky-filters.png") });
      await query.fill("000000000139");
      await expect.poll(() => page.locator("#machine-tree-scroll").evaluate((element) => element.scrollTop)).toBeLessThan(1);
      await chooseMachineStatus(page, "all");
      await query.fill("22222222");
      await openMachine(page, OTHER_MACHINE);
      await page.getByRole("button", { name: `View sessions on machine ${OTHER_MACHINE}`, exact: true }).click();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", OTHER_MACHINE);
      await expect(page.locator("#message")).toHaveValue("Keep this draft while finding a machine.");
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      await showMachineList(page);
      await expect(query).toHaveValue("22222222");
      await expect(page.locator(".machine-row")).toHaveCount(1);
      expect(searches).toHaveLength(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.getByLabel("Close settings").click();
      await showMachineList(page);
      await page.locator("#toast").waitFor({ state: "hidden" });
      await page.screenshot({ path: info.outputPath("machine-match-dark.png"), animations: "disabled" });
    });
  });
}

test("machine filters follow daemon connections without losing the current query", async ({ page, request }) => {
  await login(page);
  await page.locator("#machines-tab").click();
  const query = page.locator("#machine-search");
  const status = page.locator("#machine-status-filter");
  await query.fill("22222222");
  await chooseMachineStatus(page, "online");
  await query.focus();
  await expect(page.locator(".machine-row")).toHaveCount(1);
  await control(request, "machine", { id: OTHER_MACHINE, connected: false });
  await expect(page.locator(".machine-row")).toHaveCount(0);
  await expect(page.locator("#no-machines")).toHaveText("No machines match these filters.");
  await expect(query).toHaveValue("22222222");
  await expect(query).toBeFocused();
  await chooseMachineStatus(page, "offline");
  await expect(page.locator(".machine-row")).toHaveCount(1);
  await expect(page.locator(".machine-row .session-indicator")).toHaveAttribute("aria-label", "Offline");
  await control(request, "machine", { id: OTHER_MACHINE, connected: true });
  await expect(page.locator(".machine-row")).toHaveCount(0);
  await chooseMachineStatus(page, "all");
  await expect(page.locator(".machine-row")).toHaveCount(1);
});

test("empty inventories and sign-out clear machine-page filter state explicitly", async ({ page, request }) => {
  let empty = false;
  await page.route(inventory, async route => {
    const response = await route.fetch({ url: new URL("/api/sessions", page.url()).href });
    if (!response.ok()) return route.fulfill({ response });
    const data = await response.json();
    await route.fulfill({ response, json: empty ? { ...data, sessions: [], machines: [] } : data });
  });
  await login(page, false);
  await page.locator("#machines-tab").click();
  await page.locator("#machine-search").fill("22222222");
  empty = true;
  await control(request, "session", { id: PAYMENTS, patch: { title: "Updated inventory" } });
  await expect(page.locator("#no-machines")).toHaveText("No machines recorded. Connect an erga daemon to this server.");
  await expect(page.locator(".machine-row")).toHaveCount(0);
  await page.locator("#clear-machine-search").click();
  await expect(page.locator("#clear-machine-search")).toBeHidden();
  await expect(page.locator("#no-machines")).toBeVisible();
  empty = false;
  await control(request, "session", { id: PAYMENTS, patch: { title: "Payments API" } });
  await expect(page.locator(".machine-row")).toHaveCount(2);
  await page.locator("#machine-search").fill("22222222");
  await chooseMachineStatus(page, "offline");
  await openWorkspaceControls(page);
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#machine-search")).toHaveValue("");
  await expect(page.locator("#machine-status-filter")).toHaveAttribute("data-value", "all");
  await expect(page.locator(".machine-row")).toHaveCount(0);
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await page.locator("#machines-tab").click();
  await expect(page.locator(".machine-row")).toHaveCount(2);
});
