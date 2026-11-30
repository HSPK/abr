import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS, REVIEW, MACHINE, OTHER_MACHINE } from "./fixtures.mjs";
import { openWorkspaceControls, openMachine, chooseSessionFilter, refreshWorkspace } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function login(page, select = true) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  if (select) {
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
  }
}

test.beforeEach(async ({ request }) => { await control(request, "reset", { duplicateSources: true }); });

for (const width of [1440, 390, 320]) {
  test.describe(`machine browsing at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("machine actions replace list filters without retargeting the current draft", async ({ page, request }, info) => {
      await login(page);
      await page.locator("#message").fill("Keep this Payments draft.");
      await page.locator("#input-mode").click();
      if (width <= 820) await page.locator("#sessions-tab").tap();
      await page.locator("#session-search").fill("payments");
      await page.locator("#filter-toggle").click();
      await page.locator('[data-status="working"]').click();
      await chooseSessionFilter(page, "machine", MACHINE);
      await page.keyboard.press("Escape");
      await page.locator("#machines-tab").click();
      const row = page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"]`);
      await openMachine(page, OTHER_MACHINE);
      const browse = page.getByRole("button", { name: `View sessions on machine ${OTHER_MACHINE}`, exact: true });
      await expect(page.locator(".machine-count")).toHaveCount(0);
      if (width <= 820) {
        const box = await browse.boundingBox();
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("machines-light.png") });
      if (width <= 820) await browse.tap();
      else await browse.click();
      await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-selected", "true");
      await expect(page.locator("#session-browser")).toBeVisible();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", OTHER_MACHINE);
      await expect(page.locator("#machine-scope")).toHaveAttribute("title", OTHER_MACHINE);
      await expect(page.locator("#machine-scope-label")).toContainText("review-node");
      await expect(page.locator("#session-search")).toHaveValue("");
      await expect(page.locator('[data-status="all"]')).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
      await expect(page.locator("#message")).toHaveValue("Keep this Payments draft.");
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      await page.screenshot({ path: info.outputPath("machine-session-scope.png") });
      await page.locator("#clear-machine-filter").click();
      await expect(page.locator(".session-card")).toHaveCount(3);
      await expect(page.locator("#machine-scope")).toBeHidden();
      await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("aria-pressed", "true");

      await page.locator("#machines-tab").click();
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await page.locator("#toast").waitFor({ state: "hidden" });
      await expect(page.locator(".machine-target-footer")).toContainText("review-node");
      await page.screenshot({ path: info.outputPath("machines-dark.png") });
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });
  });
}

test("machine browsing does not select a conversation when none was selected", async ({ page, request }) => {
  await login(page, false);
  await page.locator("#machines-tab").click();
  await openMachine(page, MACHINE);
  await page.getByRole("button", { name: `View sessions on machine ${MACHINE}`, exact: true }).click();
  await expect(page.locator("#choose-session")).toBeVisible();
  await expect(page.locator("#selected-workspace")).toBeHidden();
  await expect(page.locator(".session-card")).toHaveCount(2);
  await expect(page.locator(".session-card[aria-pressed=true]")).toHaveCount(0);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
  await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", MACHINE);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("machine actions remain stable through live counts, row reordering and offline history", async ({ page, request }, info) => {
  await login(page);
  await page.locator("#message").fill("Keep the offline draft.");
  await page.locator("#machines-tab").click();
  const row = page.locator(`.machine-row[data-machine-id="${MACHINE}"]`);
  await openMachine(page, MACHINE);
  const browse = page.getByRole("button", { name: `View sessions on machine ${MACHINE}`, exact: true });
  await browse.focus();
  await browse.evaluate((element) => { window.savedMachineAction = element; });
  await control(request, "session", { id: PAYMENTS, patch: { connected: false } });
  await expect(row.locator(".machine-count")).toHaveCount(0);
  expect(await browse.evaluate((element) => element === window.savedMachineAction)).toBe(true);
  await expect(browse).toBeFocused();
  for (const id of [DOCS, `${MACHINE}:process:worker`, `${MACHINE}:herdr:payments-pane`, `${MACHINE}:process:payments-process`]) {
    await control(request, "session", { id, patch: { connected: false } });
  }
  await expect(page.locator("#machine-overview")).toContainText("0 connected");
  await expect(row.locator(".session-indicator")).toHaveAttribute("aria-label", "Online");
  await control(request, "machine", { id: MACHINE, connected: false });
  await expect(row.locator(".session-indicator")).toHaveAttribute("aria-label", "Offline");
  await expect(row.locator(".machine-count")).toHaveCount(0);
  await expect(page.locator(".machine-row").first()).toHaveAttribute("data-machine-id", OTHER_MACHINE);
  await expect(browse).toBeFocused();
  await expect(browse).toBeEnabled();
  expect(await browse.evaluate((element) => element === window.savedMachineAction)).toBe(true);
  await page.screenshot({ path: info.outputPath("offline-machine.png") });
  await browse.click();
  await expect(page.locator(".session-card")).toHaveCount(2);
  await expect.poll(() => page.locator(".session-card .session-indicator").evaluateAll(items => items.map(item => item.getAttribute("aria-label")))).toEqual(["Offline", "Draft"]);
  await expect(page.locator("#message")).toHaveValue("Keep the offline draft.");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("removing machine scope preserves other filters and sign-out clears the scope", async ({ page }) => {
  await login(page);
  await page.locator("#filter-toggle").click();
  await chooseSessionFilter(page, "machine", MACHINE);
  await page.locator('[data-status="working"]').click();
  await page.keyboard.press("Escape");
  await page.locator("#session-search").fill("payments");
  await page.locator("#clear-machine-filter").click();
  await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", "all");
  await expect(page.locator("#session-search")).toHaveValue("payments");
  await expect(page.locator('[data-status="working"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#filter-toggle")).toHaveAttribute("aria-label", "Filter sessions (1 active)");
  await expect(page.locator(".session-card")).toHaveCount(1);
  await page.locator("#filter-toggle").click();
  await chooseSessionFilter(page, "machine", MACHINE);
  await page.keyboard.press("Escape");
  await expect(page.locator("#machine-scope")).toBeVisible();
  await openWorkspaceControls(page);
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#machine-scope")).toBeHidden();
  await expect(page.locator("#machine-scope-label")).toBeEmpty();
  await expect(page.locator("#machine-scope")).not.toHaveAttribute("title");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", "all");
  await expect(page.locator("#machine-scope")).toBeHidden();
});

test("a removed machine clears stale scope and active-filter indicators", async ({ page }) => {
  let removeOther = false;
  await page.route("**/api/sessions", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    if (removeOther) {
      data.sessions = data.sessions.filter((session) => session.machineId !== OTHER_MACHINE);
      data.machines = data.machines.filter((machine) => machine.id !== OTHER_MACHINE);
    }
    await route.fulfill({ response, json: data });
  });
  await login(page);
  await page.locator("#machines-tab").click();
  await openMachine(page, OTHER_MACHINE);
  await page.getByRole("button", { name: `View sessions on machine ${OTHER_MACHINE}`, exact: true }).click();
  await expect(page.locator("#machine-scope")).toBeVisible();
  removeOther = true;
  await refreshWorkspace(page);
  await page.keyboard.press("Escape");
  await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", "all");
  await expect(page.locator("#machine-scope")).toBeHidden();
  await expect(page.locator("#machine-scope-label")).toBeEmpty();
  await expect(page.locator("#filter-toggle")).toHaveAttribute("data-active", "false");
  await expect(page.locator("#filter-toggle")).toHaveAttribute("aria-label", "Filter sessions");
  await expect(page.locator(".session-card")).toHaveCount(2);
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(`.session-card[data-session-id="${REVIEW}"]`)).toHaveCount(0);
});
