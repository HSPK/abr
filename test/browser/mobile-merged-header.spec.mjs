import { test, expect } from "@playwright/test";
import { CONTROL_URL, DOCS, PAYMENTS, TEST_TOKEN, expandSessionProjects } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function login(page, sessionId = PAYMENTS) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${sessionId}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}

test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [390, 320]) test(`mobile conversation merges abr header and message header with unified slide-out drawer at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await login(page);

  const layout = page.locator(".app-layout");
  await expect(layout).toHaveClass(/mobile-merged-header/);
  await expect(page.locator("#navigation-rail")).toBeHidden();
  await expect(page.locator("#conversation-nav-toggle")).toBeVisible();

  // Single header sits at the very top of the canvas without a navigation row above it.
  const heading = await page.locator(".conversation-heading").boundingBox();
  expect(heading.y).toBeLessThanOrEqual(12);
  expect(heading.height).toBeLessThanOrEqual(58);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`merged-closed-${width}.png`), animations: "disabled" });

  // Tapping the menu button slides in both #navigation-rail and #session-panel as one unified drawer without shifting the conversation behind it.
  const historyBefore = await page.locator(".history-panel").boundingBox();
  await page.locator("#conversation-nav-toggle").click();
  await expect(layout).toHaveClass(/sidebar-open/);
  await expect(page.locator("#navigation-rail")).toBeVisible();
  await expect(page.locator("#session-panel")).toBeVisible();
  await expect.poll(async () => page.evaluate(() => {
    const rail = document.getElementById("navigation-rail");
    const panel = document.getElementById("session-panel");
    return rail && panel && getComputedStyle(rail).transform === "none" && getComputedStyle(panel).transform === "none";
  })).toBe(true);
  const railBox = await page.locator("#navigation-rail").boundingBox();
  const panelBox = await page.locator("#session-panel").boundingBox();
  expect(railBox.height).toBe(48);
  await expect(page.locator("#session-panel .project-toggle").first()).toHaveCSS("height", "38px");
  expect(Math.abs(railBox.x - panelBox.x)).toBeLessThan(1);
  expect(Math.abs(railBox.width - panelBox.width)).toBeLessThan(1);
  expect(panelBox.y).toBe(railBox.y + railBox.height);
  expect(panelBox.y + panelBox.height).toBe(844);
  expect(await page.locator(".history-panel").boundingBox()).toEqual(historyBefore);
  await page.screenshot({ path: info.outputPath(`merged-drawer-${width}.png`), animations: "disabled" });

  // Escape closes the drawer and restores focus to the visible menu toggle (not the hidden #sessions-tab).
  await page.keyboard.press("Escape");
  await expect(layout).not.toHaveClass(/sidebar-open/);
  await expect(page.locator("#navigation-rail")).toBeHidden();
  await expect(page.locator("#conversation-nav-toggle")).toBeFocused();

  // Switching to a session tools panel keeps the single merged header with its own menu toggle.
  await page.locator("#message-panel-choice").click();
  await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  await expect(page.locator("#session-tools-nav-toggle")).toBeVisible();
  await expect(page.locator("#navigation-rail")).toBeHidden();
  const toolsHeading = await page.locator(".session-tools-heading").boundingBox();
  expect(toolsHeading.y).toBeLessThanOrEqual(12);
  await page.screenshot({ path: info.outputPath(`merged-tools-${width}.png`), animations: "disabled" });

  // Opening the drawer from session tools and switching to Machines restores the top #navigation-rail.
  await page.locator("#session-tools-nav-toggle").click();
  await expect(page.locator("#machines-tab")).toBeVisible();
  await page.locator("#machines-tab").click();
  await expect(layout).not.toHaveClass(/mobile-merged-header/);
  await expect(page.locator("#navigation-rail")).toBeVisible();
  await expect(page.locator("#machines-page")).toBeVisible();

  // Navigating back to Sessions opens the drawer; selecting DOCS returns cleanly to merged single header.
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#session-panel")).toBeVisible();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(layout).toHaveClass(/mobile-merged-header/);
  await expect(page.locator("#navigation-rail")).toBeHidden();
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Documentation build");
});

test("desktop layout keeps the left vertical navigation rail and hides mobile menu toggles", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await expect(page.locator(".app-layout")).not.toHaveClass(/mobile-merged-header/);
  await expect(page.locator("#navigation-rail")).toBeVisible();
  await expect(page.locator("#conversation-nav-toggle")).toBeHidden();
});
