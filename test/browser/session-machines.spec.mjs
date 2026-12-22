import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, MACHINE, OTHER_MACHINE, MACHINE_HOSTNAME, OTHER_MACHINE_HOSTNAME } from "./fixtures.mjs";
import { openSidebar, openWorkspaceControls, chooseSessionFilter } from "./panels.mjs";

const OTHER_SESSION = `${OTHER_MACHINE}:extension:archive`;
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await expandSessionProjects(page);
}
test.beforeEach(async ({ request }) => {
  await control(request, "reset");
  await control(request, "session", { id: OTHER_SESSION, patch: {
    title: "Payments API", cwd: "/workspace/services/payments-api", connected: true, activity: "running",
  } });
});

for (const width of [1440, 390, 320]) {
  test.describe(`session machine identity at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width <= 820, hasTouch: width <= 820 });
    test("visible machine context distinguishes identical sessions and hostname search preserves the target", async ({ page, request }, info) => {
      await login(page);
      await page.locator("#session-search").fill("Payments API");
      await expect(page.locator(".session-card")).toHaveCount(2);
      await expect(page.locator(".project-open .card-machine-name")).toHaveText([MACHINE_HOSTNAME, OTHER_MACHINE_HOSTNAME]);
      await expect(page.locator(".project-toggle").last()).toHaveAccessibleName(`Collapse payments-api on ${OTHER_MACHINE_HOSTNAME}`);
      await expect(page.locator(".session-card .card-machine-name")).toHaveText([MACHINE_HOSTNAME, OTHER_MACHINE_HOSTNAME]);
      await page.screenshot({ path: info.outputPath("same-name-machine-context.png"), fullPage: true });
      const other = page.locator(".session-card").filter({ has: page.locator(".card-machine-name", { hasText: OTHER_MACHINE_HOSTNAME }) });
      await other.click();
      await expect(other).toHaveAttribute("data-session-id", OTHER_SESSION);
      await expect(other).toHaveAttribute("aria-pressed", "true");
      await page.locator("#message").fill("Keep this draft on the review machine.");
      await page.locator("#input-mode").click();
      await openSidebar(page);
      await page.locator("#session-search").fill(OTHER_MACHINE_HOSTNAME.toUpperCase());
      await expect(page.locator(".session-card")).toHaveCount(1);
      await expect(page.locator(".card-machine")).toHaveCount(0);
      await page.locator("#session-search").fill(MACHINE_HOSTNAME);
      await expect(page.locator(".session-card")).toHaveCount(2);
      await expect(page.locator("#message")).toHaveValue("Keep this draft on the review machine.");
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      await page.locator("#session-search").fill("");
      await page.locator("#filter-toggle").click();
      await chooseSessionFilter(page, "machine", OTHER_MACHINE);
      await expect(page.locator("#registry-options .filter-choices")).toHaveCount(0);
      await expect(page.locator("#machine-filter")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.locator("#registry-options")).toBeHidden();
      await expect(page.locator("#machine-scope-label")).toContainText(OTHER_MACHINE_HOSTNAME);
      await expect(page.locator(".card-machine")).toHaveCount(0);
      await expect(page.locator(".session-card[aria-pressed=true]")).toHaveAttribute("data-session-id", OTHER_SESSION);
      await page.locator("#clear-machine-filter").click();
      await expect(page.locator(".session-card .card-machine")).toHaveCount(2);
      await expect(page.locator(".project-open .card-machine")).toHaveCount(2);
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.getByLabel("Close settings").click();
      await openSidebar(page);
      await page.screenshot({ path: info.outputPath("machine-context-dark.png"), fullPage: true, animations: "disabled" });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });
  });
}

test("hostname changes update card labels and cached search without replacing the selected button", async ({ page, request }) => {
  await login(page);
  const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  await card.click();
  await page.locator("#message").fill("Keep draft through hostname updates.");
  await card.evaluate(element => { window.selectedMachineCard = element; });
  await control(request, "machine", { id: MACHINE, hostname: "renamed-development-host", connected: true });
  await expect(card.locator(".card-machine-name")).toHaveText("renamed-development-host");
  expect(await card.evaluate(element => element === window.selectedMachineCard)).toBe(true);
  await expect(card.locator(".session-indicator")).toHaveAttribute("data-state", "draft");
  await page.locator("#session-search").fill("renamed-development-host");
  await expect(page.locator(".session-card")).toHaveCount(2);
  await page.locator("#session-search").fill(MACHINE_HOSTNAME);
  await expect(page.locator(".session-card")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("Keep draft through hostname updates.");
});

test("session and project ambiguities resolve independently as names change", async ({ page, request }) => {
  await login(page);
  await control(request, "session", { id: OTHER_SESSION, patch: { title: "Different session" } });
  await expect(page.locator(".session-card .card-machine")).toHaveCount(0);
  await expect(page.locator(".project-open .card-machine")).toHaveCount(2);
  await control(request, "session", { id: OTHER_SESSION, patch: { title: "Payments API", cwd: "/workspace/review" } });
  await expect(page.locator(".project-open .card-machine")).toHaveCount(0);
  await page.locator("#session-search").fill("Payments API");
  await expect(page.locator(".session-card .card-machine")).toHaveCount(2);
});

test("empty additional machines do not add redundant identity lines to a single-machine session list", async ({ page }) => {
  await page.route(/\/api\/sessions(?:\?.*)?$/, async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const data = await response.json();
    if (!data.sessions) return route.fulfill({ response });
    data.sessions = data.sessions.filter(session => session.machineId === MACHINE);
    await route.fulfill({ response, json: data });
  });
  await login(page);
  await expect(page.locator(".session-card")).toHaveCount(2);
  await expect(page.locator(".card-machine")).toHaveCount(0);
  await page.locator("#session-search").fill(MACHINE_HOSTNAME);
  await expect(page.locator(".session-card")).toHaveCount(2);
});

test("long identical hostnames retain distinct visible IDs on a narrow screen", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const hostname = "long-shared-development-machine-name-".repeat(5);
  for (const id of [MACHINE, OTHER_MACHINE]) await control(request, "machine", { id, hostname, connected: true });
  await login(page);
  await page.locator("#session-search").fill("Payments API");
  const ids = ["11111111\u20261111", "22222222\u20262222"];
  await expect(page.locator(".project-open .card-machine-id")).toHaveText(ids);
  await expect(page.locator(".session-card .card-machine-id")).toHaveText(ids);
  for (const id of await page.locator(".card-machine-id").all()) {
    await expect(id).toBeVisible();
    const geometry = await id.evaluate(element => ({
      right: element.getBoundingClientRect().right,
      cardRight: element.closest(".inventory-row").getBoundingClientRect().right,
      width: element.clientWidth, scrollWidth: element.scrollWidth,
    }));
    expect(geometry.right).toBeLessThanOrEqual(geometry.cardRight);
    expect(geometry.scrollWidth).toBe(geometry.width);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
