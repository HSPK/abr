import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, MACHINE, OTHER_MACHINE, PAYMENTS } from "./fixtures.mjs";
import { openMachine, newMachineTab } from "./panels.mjs";

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: {} });
  expect(response.ok()).toBe(true);
});

for (const width of [1440, 390]) test(`machine inventory shares session rows and clean empty states at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await expect(page.locator("#choose-session .brand-mark,#choose-session svg")).toHaveCount(0);
  const style = element => {
    const css = getComputedStyle(element);
    return { height: element.getBoundingClientRect().height, padding: css.padding, gap: css.gap, radius: css.borderRadius,
      font: getComputedStyle(element.querySelector(".inventory-title")).font };
  };
  const sessionStyle = await page.locator(".session-card").first().evaluate(style);
  await page.locator("#machines-tab").click();
  await expect(page.locator(".machine-empty svg,.machine-empty .brand-mark")).toHaveCount(0);
  await expect(page.locator("#machine-panel")).toHaveClass(/inventory-sidebar/);
  await expect(page.locator("#machine-matches,#machine-total,.machine-sidebar-footer")).toHaveCount(0);
  expect(await page.locator(".machine-select").first().evaluate(style)).toEqual(sessionStyle);
  await expect(page.locator("#machine-list .project-group,#machine-list [aria-expanded],#machine-list [data-session-id]")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("machine-empty.png"), fullPage: true });
  await openMachine(page, MACHINE);
  await expect(page.locator("#machine-overview .machine-overview-grid")).toBeVisible();
  await expect(page.locator(".machine-stat-strip")).toHaveCount(0);
  await expect(page.locator(".machine-detail-heading .machine-tabs")).toBeVisible();
  await expect(page.getByRole("tab", { name: "Overview", exact: true }).locator(".icon-machines")).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "Settings", exact: true }).locator(".icon-settings")).toHaveCount(1);
  await expect(page.locator("#machine-overview")).toContainText("Browse root");
  await page.screenshot({ path: info.outputPath("machine-overview.png"), fullPage: true });
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["文件浏览", "Terminal"]);
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.fonts.check('12px "Noto Sans SC Nav"', "文件浏览"))).toBe(true);
  await page.screenshot({ path: info.outputPath("new-tab-menu.png"), fullPage: true });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "New tab", exact: true })).toBeFocused();
  await newMachineTab(page, "files");
  await expect(page.getByRole("tab", { name: "文件浏览", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "文件浏览", exact: true }).locator(".icon-folder")).toHaveCount(1);
  await newMachineTab(page, "files");
  await expect(page.getByRole("tab", { name: "文件浏览", exact: true })).toHaveCount(2);
  expect(await page.locator(".machine-tab-item [role=tab]").allTextContents()).toEqual(["文件浏览", "文件浏览"]);
  const ids = await page.locator(".machine-tab-item").evaluateAll(items => items.map(item => item.dataset.tabId));
  expect(new Set(ids).size).toBe(2);
  await page.locator(".machine-tab-item[data-active=true] .machine-tab-close").click();
  await expect(page.getByRole("tab", { name: "文件浏览", exact: true })).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const width of [1440, 390, 320]) test(`machine settings share overview alignment and preserve controls at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.locator("#machines-tab").click();
  await openMachine(page, MACHINE);
  const geometry = panel => panel.evaluate(element => {
    const row = element.querySelector(".machine-summary > div"), css = getComputedStyle(row);
    return { padding: getComputedStyle(element).padding, columns: css.gridTemplateColumns, gap: css.columnGap };
  });
  const overview = await geometry(page.locator("#machine-overview"));
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  expect(await geometry(page.locator("#machine-settings"))).toEqual(overview);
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
  expect(await page.locator("#machine-settings").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("machine-settings.png"), fullPage: true, animations: "disabled" });
});

test("machine pin and hover preview reuse session behavior without changing drafts or detail geometry", async ({ page }, info) => {
  await login(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Preserved through machine pinning");
  await page.locator("#machines-tab").click();
  await openMachine(page, MACHINE);
  await page.locator("#machine-pin").click();
  await expect(page.locator("#machine-panel")).toBeHidden();
  expect(await page.locator("#machine-panel").evaluate(element => element.inert)).toBe(true);
  const before = await page.locator(".machine-detail").boundingBox();
  await page.mouse.move(900, 600);
  await page.locator("#machines-tab").hover();
  await expect(page.locator("#machine-panel")).toBeVisible();
  await expect(page.locator("#machine-panel")).toHaveCSS("opacity", "1");
  await expect(page.locator("#machine-search")).not.toBeFocused();
  const after = await page.locator(".machine-detail").boundingBox();
  expect({ x: after.x, width: after.width }).toEqual({ x: before.x, width: before.width });
  await page.screenshot({ path: info.outputPath("machine-hover.png"), fullPage: true });
  await page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"] .machine-select`).click();
  await expect(page.locator("#machine-panel")).toBeHidden();
  await expect(page.locator(".machine-target-footer")).toContainText("review-node");
  await expect(page.locator("#message")).toHaveValue("Preserved through machine pinning");
  await page.locator("#machines-tab").click();
  await expect(page.locator("#machines-page")).toHaveAttribute("data-pinned", "false");
  await expect(page.locator("#machine-panel")).toBeHidden();
  await page.mouse.move(900, 600);
  await page.locator("#machines-tab").hover();
  await page.locator("#machine-pin").click();
  await expect(page.locator("#machines-page")).toHaveAttribute("data-pinned", "true");
  await page.locator("#machine-pin").click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.machinePinned)).toBe(false);
  await page.reload();
  await expect(page.locator("#machines-page")).toBeVisible();
  await expect(page.locator("#machine-panel")).toBeHidden();
  await page.mouse.move(900, 600);
  await page.locator("#machines-tab").hover();
  await expect(page.locator("#machine-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#machine-panel")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Preserved through machine pinning");
});
