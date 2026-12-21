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
  await expect(page.locator("#conversation-nav-toggle .icon-sidebar")).toBeVisible();
  const position = await page.locator("#conversation-nav-toggle .icon-sidebar").boundingBox();
  for (const selector of ["#conversation-nav-toggle", "#session-actions-toggle"]) {
    await expect(page.locator(`${selector} svg`)).toHaveCSS("width", "16px");
    await expect(page.locator(selector)).toHaveCSS("height", "44px");
  }

  // Single header sits at the very top of the canvas without a navigation row above it.
  const heading = await page.locator(".conversation-heading").boundingBox();
  expect(heading.y).toBeLessThanOrEqual(12);
  expect(heading.height).toBe(48);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`merged-closed-${width}.png`), animations: "disabled" });

  // The brand is inside the drawer, which overlays the conversation.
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
  expect(await page.locator("#session-pin .icon-sidebar").boundingBox()).toEqual(position);
  expect(railBox.height).toBe(heading.height);
  await expect(page.locator("#session-panel .project-toggle").first()).toHaveCSS("height", "32px");
  expect(Math.abs(railBox.x - panelBox.x)).toBeLessThan(1);
  expect(Math.abs(railBox.width - panelBox.width)).toBeLessThan(1);
  expect(panelBox.y).toBe(railBox.y);
  expect(panelBox.y + panelBox.height).toBe(844);
  const selected = await page.locator('.session-card[aria-pressed="true"]').boundingBox();
  expect(selected.x - panelBox.x).toBeCloseTo(panelBox.x + panelBox.width - selected.x - selected.width, 0);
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
  await expect(page.locator("#session-tools-nav-toggle .icon-sidebar")).toHaveCSS("width", "16px");
  expect(await page.locator("#session-tools-nav-toggle .icon-sidebar").boundingBox()).toEqual(position);
  await expect(page.locator("#navigation-rail")).toBeHidden();
  const toolsHeading = await page.locator(".session-tools-heading").boundingBox();
  expect(toolsHeading.height).toBe(heading.height);
  expect(toolsHeading.y).toBeLessThanOrEqual(12);
  await page.screenshot({ path: info.outputPath(`merged-tools-${width}.png`), animations: "disabled" });

  // Expanding Machines keeps the tools open until a machine is selected.
  await page.locator("#session-tools-nav-toggle").click();
  await expect(page.locator("#machines-tab")).toBeVisible();
  await page.locator("#machines-tab").click();
  await expect(page.locator("#session-tools-panel")).toBeVisible();
  await page.locator(".machine-select").first().click();
  await expect(page.locator("#navigation-rail")).toBeHidden();
  await expect(page.locator("#machines-page")).toBeVisible();

  await page.locator("#sidebar-trigger .icon-sidebar").click();
  await expect(page.locator("#session-panel")).toBeVisible();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(layout).toHaveClass(/mobile-merged-header/);
  await expect(page.locator("#navigation-rail")).toBeHidden();
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Documentation build");
});

test("desktop layout keeps the brand inside the sidebar and hides mobile menu toggles", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await expect(page.locator(".app-layout")).not.toHaveClass(/mobile-merged-header/);
  await expect(page.locator("#session-panel #navigation-rail")).toBeVisible();
  await expect(page.locator("#conversation-nav-toggle")).toBeHidden();
});
