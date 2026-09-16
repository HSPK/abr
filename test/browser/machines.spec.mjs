import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS, REVIEW, MACHINE, OTHER_MACHINE } from "./fixtures.mjs";
import { openWorkspaceControls } from "./panels.mjs";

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
      await page.locator("#input-mode").selectOption("enqueue");
      if (width <= 820) await page.locator("#sidebar-toggle").tap();
      await page.locator("#session-search").fill("payments");
      await page.locator("#filter-toggle").click();
      await page.locator('[data-status="working"]').click();
      await page.locator("#source-filter").selectOption("extension");
      await page.locator("#secondary-sources").check();
      await page.locator("#machine-filter").selectOption(MACHINE);
      await page.keyboard.press("Escape");
      await page.locator("#machines-tab").click();
      const row = page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"]`);
      const browse = row.getByRole("button", { name: `View sessions on machine ${OTHER_MACHINE}`, exact: true });
      await expect(row.locator(".machine-count")).toHaveText("2");
      await expect(page.locator(`.machine-row[data-machine-id="${MACHINE}"] .machine-count`)).toHaveText("3");
      if (width <= 820) {
        const box = await browse.boundingBox();
        expect(box.height).toBeGreaterThanOrEqual(44);
        await expect(row.locator(".machine-count-label")).toBeVisible();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("machines-light.png") });
      if (width <= 820) await browse.tap();
      else await browse.click();
      await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-selected", "true");
      await expect(page.locator("#session-browser")).toBeVisible();
      await expect(page.locator("#machine-filter")).toHaveValue(OTHER_MACHINE);
      await expect(page.locator("#machine-scope")).toHaveAttribute("title", OTHER_MACHINE);
      await expect(page.locator("#machine-scope-label")).toContainText("22222222");
      await expect(page.locator("#session-search")).toHaveValue("");
      await expect(page.locator("#source-filter")).toHaveValue("all");
      await expect(page.locator("#secondary-sources")).not.toBeChecked();
      await expect(page.locator('[data-status="all"]')).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".session-card")).toHaveCount(2);
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
      await expect(page.locator("#message")).toHaveValue("Keep this Payments draft.");
      await expect(page.locator("#input-mode")).toHaveValue("enqueue");
      await page.screenshot({ path: info.outputPath("machine-session-scope.png") });
      await page.locator("#clear-machine-filter").click();
      await expect(page.locator(".session-card")).toHaveCount(5);
      await expect(page.locator("#machine-scope")).toBeHidden();
      await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("aria-pressed", "true");

      await page.locator("#machines-tab").click();
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await page.locator("#toast").waitFor({ state: "hidden" });
      if (width <= 820) await expect(row).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      else {
        await row.hover();
        await expect(row).toHaveCSS("background-color", "rgb(34, 34, 34)");
        await page.locator("#machines-tab").hover();
      }
      await page.screenshot({ path: info.outputPath("machines-dark.png") });
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });
  });
}

test("machine browsing does not select a conversation when none was selected", async ({ page, request }) => {
  await login(page, false);
  await page.locator("#machines-tab").click();
  await page.locator(`.machine-row[data-machine-id="${MACHINE}"] .machine-browse`).click();
  await expect(page.locator("#choose-session")).toBeVisible();
  await expect(page.locator("#selected-workspace")).toBeHidden();
  await expect(page.locator(".session-card")).toHaveCount(3);
  await expect(page.locator(".session-card[aria-pressed=true]")).toHaveCount(0);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
  await expect(page.locator("#machine-filter")).toHaveValue(MACHINE);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("machine actions remain stable through live counts, row reordering and offline history", async ({ page, request }, info) => {
  await login(page);
  await page.locator("#message").fill("Keep the offline draft.");
  await page.locator("#machines-tab").click();
  const row = page.locator(`.machine-row[data-machine-id="${MACHINE}"]`);
  const browse = row.locator(".machine-browse");
  await browse.focus();
  await browse.evaluate((element) => { window.savedMachineAction = element; });
  await control(request, "session", { id: PAYMENTS, patch: { connected: false } });
  await expect(row.locator(".machine-count")).toHaveText("4");
  expect(await browse.evaluate((element) => element === window.savedMachineAction)).toBe(true);
  await expect(browse).toBeFocused();
  for (const id of [DOCS, `${MACHINE}:process:worker`, `${MACHINE}:herdr:payments-pane`, `${MACHINE}:process:payments-process`]) {
    await control(request, "session", { id, patch: { connected: false } });
  }
  await expect(row.locator(".machine-session-detail")).toHaveText("0 connected");
  await expect(row.locator(".machine-status")).toHaveText("Online");
  await control(request, "machine", { id: MACHINE, connected: false });
  await expect(row.locator(".machine-status")).toHaveText("Offline");
  await expect(row.locator(".machine-count")).toHaveText("5");
  await expect(page.locator(".machine-row").first()).toHaveAttribute("data-machine-id", OTHER_MACHINE);
  await expect(browse).toBeFocused();
  await expect(browse).toBeEnabled();
  expect(await browse.evaluate((element) => element === window.savedMachineAction)).toBe(true);
  await page.screenshot({ path: info.outputPath("offline-machine.png") });
  await browse.click();
  await expect(page.locator(".session-card")).toHaveCount(5);
  await expect(page.locator(".session-card .card-status")).toHaveText(Array(5).fill("Offline"));
  await expect(page.locator("#message")).toHaveValue("Keep the offline draft.");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("removing machine scope preserves other filters and sign-out clears the scope", async ({ page }) => {
  await login(page);
  await page.locator("#filter-toggle").click();
  await page.locator("#machine-filter").selectOption(MACHINE);
  await page.locator("#source-filter").selectOption("extension");
  await page.locator('[data-status="working"]').click();
  await page.keyboard.press("Escape");
  await page.locator("#session-search").fill("payments");
  await page.locator("#clear-machine-filter").click();
  await expect(page.locator("#machine-filter")).toHaveValue("all");
  await expect(page.locator("#source-filter")).toHaveValue("extension");
  await expect(page.locator("#session-search")).toHaveValue("payments");
  await expect(page.locator('[data-status="working"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#filter-toggle")).toHaveAttribute("aria-label", "Filter sessions (2 active)");
  await expect(page.locator(".session-card")).toHaveCount(1);
  await page.locator("#filter-toggle").click();
  await page.locator("#machine-filter").selectOption(MACHINE);
  await page.keyboard.press("Escape");
  await expect(page.locator("#machine-scope")).toBeVisible();
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#machine-scope")).toBeHidden();
  await expect(page.locator("#machine-scope-label")).toBeEmpty();
  await expect(page.locator("#machine-scope")).not.toHaveAttribute("title");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator("#machine-filter")).toHaveValue("all");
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
  await page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"] .machine-browse`).click();
  await expect(page.locator("#machine-scope")).toBeVisible();
  removeOther = true;
  await page.locator("#refresh").click();
  await expect(page.locator("#machine-filter")).toHaveValue("all");
  await expect(page.locator("#machine-scope")).toBeHidden();
  await expect(page.locator("#machine-scope-label")).toBeEmpty();
  await expect(page.locator("#filter-toggle")).toHaveAttribute("data-active", "false");
  await expect(page.locator("#filter-toggle")).toHaveAttribute("aria-label", "Filter sessions");
  await expect(page.locator(".session-card")).toHaveCount(3);
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(`.session-card[data-session-id="${REVIEW}"]`)).toHaveCount(0);
});
