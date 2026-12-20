import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, MACHINE, MACHINE_HOSTNAME, OTHER_MACHINE, PAYMENTS } from "./fixtures.mjs";
import { openMachine, newMachineTab } from "./panels.mjs";

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await expandSessionProjects(page);
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: {} });
  expect(response.ok()).toBe(true);
});

for (const width of [1440, 390]) test(`machine inventory shares session rows and clean empty states at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await expect(page.locator("#choose-session")).toBeVisible();
  const style = element => {
    const css = getComputedStyle(element);
    return { height: element.getBoundingClientRect().height, padding: css.padding, gap: css.gap, radius: css.borderRadius,
      font: getComputedStyle(element.querySelector(".inventory-title")).font };
  };
  const sessionStyle = await page.locator(".session-card").first().evaluate(style);
  await page.locator("#machines-tab").click();
  await expect(page.locator("#machines-page")).toBeHidden();
  await expect(page.locator("#session-panel #machine-panel")).toBeVisible();
  await expect(page.locator("#machine-matches,#machine-total,.machine-sidebar-footer")).toHaveCount(0);
  expect(await page.locator(".machine-select").first().evaluate(style)).toEqual(sessionStyle);
  await expect(page.locator("#machine-list .project-group,#machine-list [aria-expanded],#machine-list [data-session-id]")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("machine-empty.png"), fullPage: true });
  await openMachine(page, MACHINE);
  await expect(page.locator("#machine-overview .machine-overview-grid")).toBeVisible();
  await expect(page.locator(".machine-stat-strip")).toHaveCount(0);
  await expect(page.locator(".machine-detail-heading .machine-tabs")).toBeVisible();
  await expect(page.locator(".machine-tab").first()).toHaveCSS("font-family", /^system-ui\b/);
  await expect(page.getByRole("tab", { name: "Overview", exact: true }).locator(".icon-machines")).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "Settings", exact: true }).locator(".icon-settings")).toHaveCount(1);
  await expect(page.locator("#machine-overview")).toContainText("Browse root");
  await page.screenshot({ path: info.outputPath("machine-overview.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Files", "Terminal"]);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: info.outputPath("new-tab-menu.png"), fullPage: true });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "New tab", exact: true })).toBeFocused();
  await newMachineTab(page, "files");
  await expect(page.getByRole("tab", { name: "Files", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Files", exact: true }).locator(".icon-folder")).toHaveCount(1);
  await newMachineTab(page, "files");
  await expect(page.getByRole("tab", { name: "Files", exact: true })).toHaveCount(2);
  expect(await page.locator(".machine-tab-item [role=tab]").allTextContents()).toEqual(["Files", "Files"]);
  const ids = await page.locator(".machine-tab-item").evaluateAll(items => items.map(item => item.dataset.tabId));
  expect(new Set(ids).size).toBe(2);
  await page.locator(".machine-tab-item[data-active=true] .machine-tab-close").click();
  await expect(page.getByRole("tab", { name: "Files", exact: true })).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const width of [1440, 390, 320]) test(`machine settings share overview alignment and preserve controls at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.locator("#machines-tab").click();
  await openMachine(page, MACHINE);
  const heading = page.getByRole("heading", { name: MACHINE_HOSTNAME, exact: true });
  await expect(heading).toBeVisible();
  const overview = await heading.boundingBox();
  const copy = page.locator("#machine-overview .overview-copy");
  await expect(copy).toBeInViewport({ ratio: 1 });
  expect(await copy.evaluate(button => button.previousElementSibling.getBoundingClientRect().right <= button.getBoundingClientRect().left)).toBe(true);
  await page.locator("#machine-overview-tab").press("ArrowRight");
  await expect(page.locator("#machine-settings-tab")).toBeFocused();
  expect(await heading.boundingBox()).toEqual(overview);
  const target = page.locator("#machine-settings .tmux-target-fields .select-control-trigger");
  await expect(target).toHaveText("New isolated session");
  expect(await target.locator("span").first().evaluate(value => value.scrollWidth <= value.clientWidth)).toBe(true);
  await page.getByLabel("Default directory", { exact: true }).fill("/workspace/custom");
  await expect(page.getByLabel("Show hidden files")).toBeChecked();
  await page.getByLabel("Show hidden files").uncheck();
  await page.locator("#terminal-font-size").click();
  await page.getByRole("option", { name: "16 px", exact: true }).click();
  await page.getByRole("tab", { name: "Overview", exact: true }).click();
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await expect(page.getByLabel("Default directory", { exact: true })).toHaveValue("/workspace/custom");
  await expect(page.getByLabel("Show hidden files")).not.toBeChecked();
  await expect(page.locator("#terminal-font-size")).toHaveText("16 px");
  await target.click();
  await page.getByRole("option", { name: "Shared tmux session", exact: true }).click();
  await page.getByLabel("Target session", { exact: true }).fill("workspace");
  await expect(page.getByRole("button", { name: "Save launch settings" })).toBeEnabled();
  expect(await page.locator("#machine-settings").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("machine-settings.png"), fullPage: true, animations: "disabled" });
});

test("offline machines never display launch settings from the previous machine", async ({ page, request }) => {
  await login(page);
  await openMachine(page, OTHER_MACHINE);
  await page.locator("#machine-settings-tab").click();
  await expect(page.locator(".session-launch-settings .tmux-target-fields")).toBeVisible();
  await openMachine(page, MACHINE);
  await page.locator("#machine-settings-tab").click();
  await expect(page.locator(".session-launch-settings .tmux-target-fields")).toBeVisible();
  const response = await request.post(`${CONTROL_URL}/machine`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { id: OTHER_MACHINE, connected: false } });
  expect(response.ok()).toBe(true);
  await expect(page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"]`)).toHaveAttribute("data-connected", "false");
  await openMachine(page, OTHER_MACHINE);
  await expect(page.locator("#machine-settings .machine-target-status")).toHaveText("Offline");
  await expect(page.locator(".session-launch-settings")).toHaveText("Machine is offline.");
});

test("machine selection survives a shared sidebar preview and reload without changing drafts", async ({ page }, info) => {
  await login(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Preserved through machine pinning");
  await page.locator("#machines-tab").click();
  await openMachine(page, MACHINE);
  await page.locator("#session-pin").click();
  await expect(page.locator("#machine-panel")).toBeHidden();
  await expect(page.locator("#session-panel")).toHaveAttribute("inert");
  const before = await page.locator(".machine-detail").boundingBox();
  await page.mouse.move(900, 600);
  await page.locator("#sidebar-trigger").hover();
  await expect(page.locator("#machine-panel")).toBeVisible();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  await expect(page.locator("#machine-search")).not.toBeFocused();
  const after = await page.locator(".machine-detail").boundingBox();
  expect({ x: after.x, width: after.width }).toEqual({ x: before.x, width: before.width });
  await page.screenshot({ path: info.outputPath("machine-hover.png"), fullPage: true });
  await page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"] .machine-select`).click();
  await expect(page.locator("#machine-panel")).toBeHidden();
  await expect(page.locator("#machine-overview h2")).toHaveText("review-node");
  await expect(page.locator("#message")).toHaveValue("Preserved through machine pinning");
  await page.reload();
  await expect(page.locator("#machines-page")).toBeVisible();
  await expect(page.locator(".machine-target-footer")).toHaveAttribute("data-machine-id", OTHER_MACHINE);
  await expect(page.locator("#machine-panel")).toBeHidden();
  await page.mouse.move(900, 600);
  await page.locator("#sidebar-trigger").hover();
  await expect(page.locator("#machine-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#machine-panel")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Preserved through machine pinning");
});
