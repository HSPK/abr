import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, MACHINE, OTHER_MACHINE } from "./fixtures.mjs";
import { openWorkspaceControls, chooseMachineStatus, openMachine, showMachineList, sidebarAction } from "./panels.mjs";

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

test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390, 320]) {
  test.describe(`machine ID copying at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width <= 820, hasTouch: width <= 820 });

    test("Copy ID preserves page, filters and the current draft while copying the exact identifier", async ({ page, context, request }, info) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await login(page);
      await page.locator("#message").fill("Keep this draft when copying an ID.");
      await page.locator("#input-mode").click();
      await showMachineList(page);
      await sidebarAction(page, "machines", "Search machines");
      await expect(page.locator("#machine-search")).toBeFocused();
      await page.locator("#machine-search").fill("22222222");
      await chooseMachineStatus(page, "online");
      await openMachine(page, OTHER_MACHINE);
      const copy = page.getByRole("button", { name: `Copy machine ID ${OTHER_MACHINE}`, exact: true });
      const browse = page.getByRole("button", { name: `View sessions on machine ${OTHER_MACHINE}`, exact: true });
      if (width <= 820) {
        for (const button of [copy, browse]) {
          const bounds = await button.boundingBox();
          expect(bounds.width).toBeGreaterThanOrEqual(44);
          expect(bounds.height).toBeGreaterThanOrEqual(44);
        }
        await copy.tap();
      } else await copy.click();
      await expect(page.locator("#toast")).toBeHidden();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(OTHER_MACHINE);
      await expect(page.locator("#machines-tab")).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator("#machine-overview")).toBeVisible();
      await expect(page.locator("#machine-search")).toHaveValue("22222222");
      await expect(page.getByLabel("Clear machine status filter")).toHaveText("Online");
      await expect(page.locator("#message")).toHaveValue("Keep this draft when copying an ID.");
      await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("machine-copy-light.png") });
      await showMachineList(page);
      await page.locator("#machine-search").fill("");
      await openMachine(page, MACHINE);
      await page.getByRole("button", { name: `Copy machine ID ${MACHINE}`, exact: true }).click();
      await expect(page.locator("#toast")).toBeHidden();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(MACHINE);
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await page.locator("#toast").waitFor({ state: "hidden" });
      await page.screenshot({ path: info.outputPath("machine-copy-dark.png") });
      await openMachine(page, OTHER_MACHINE);
      await browse.click();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", OTHER_MACHINE);
      await expect(page.locator("#message")).toHaveValue("Keep this draft when copying an ID.");
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });
  });
}

test("clipboard denial is explicit and offline machine identifiers remain copyable", async ({ page, context, request }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await openMachine(page, OTHER_MACHINE);
  const copy = page.getByRole("button", { name: `Copy machine ID ${OTHER_MACHINE}`, exact: true });
  await page.evaluate(() => {
    window.originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async () => { throw new DOMException("Denied in fixture", "NotAllowedError"); },
    } });
    document.execCommand = () => false;
  });
  await copy.click();
  await expect(copy).toHaveAccessibleDescription(/Clipboard access was denied/);
  await expect(page.locator("#toast")).toBeHidden();
  await expect(page.locator("#machines-page")).toBeVisible();
  await control(request, "machine", { id: OTHER_MACHINE, connected: false });
  await expect(page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"] .session-indicator`)).toHaveAttribute("aria-label", "Offline");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: window.originalClipboard });
    delete window.originalClipboard;
  });
  await copy.click();
  await expect(page.locator("#toast")).toBeHidden();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(OTHER_MACHINE);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
