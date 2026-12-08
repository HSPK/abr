import { expect } from "@playwright/test";

export async function expectDividerCentered(handle, before, after, orientation = "vertical") {
  await expect(handle).toBeVisible();
  await expect.poll(async () => {
    const [grip, first, last] = await Promise.all([handle.boundingBox(), before.boundingBox(), after.boundingBox()]);
    if (!grip || !first || !last) throw new Error("Divider and adjacent panels must be visible");
    const position = orientation === "vertical" ? "x" : "y", size = orientation === "vertical" ? "width" : "height";
    return Math.abs(grip[position] + grip[size] / 2 - (first[position] + first[size] + last[position]) / 2);
  }, { message: "Divider must be centered between its adjacent panels" }).toBeLessThan(0.6);
}

export async function openUserIndex(page) {
  if (await page.locator("#user-index-panel[hidden]").count()) {
    if (await page.locator("#sessions-page").isHidden() || await page.locator("#sessions-tab").getAttribute("aria-expanded") === "true") {
      await page.locator("#sessions-tab").click();
    }
    await page.locator("#user-overview").press("ArrowRight");
  }
}

export async function openWorkspaceControls(page) {
  if (await page.locator("#settings-page").isHidden()) await page.locator("#workspace-menu-toggle").click();
}

export async function refreshWorkspace(page) {
  await page.locator("#workspace-menu-toggle").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Refresh", exact: true }).click();
}

export async function chooseSessionFilter(page, kind, value) {
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
  if (await page.locator("#registry-options").isHidden()) await page.locator("#filter-toggle").click();
  await page.locator(`#${kind}-filter`).click();
  await page.locator(`.session-filter-select-menu [role="option"][data-value=${JSON.stringify(value)}]`).click();
}

export async function chooseMachineStatus(page, status) {
  const label = { all: "All states", online: "Online", offline: "Offline" }[status];
  if (!label) throw new Error("Unknown machine filter fixture");
  await showMachineList(page);
  if (!await page.locator("#machine-status-filter").isVisible()) await page.getByRole("button", { name: "Filter machines", exact: true }).click();
  await page.locator("#machine-status-filter").click();
  await page.getByRole("option", { name: label, exact: true }).click();
}

export async function openMachine(page, id) {
  await showMachineList(page);
  await page.locator(`.machine-row[data-machine-id="${id}"] .machine-select`).click();
}

async function showMachineList(page) {
  if (await page.locator("#machine-search").isVisible()) return;
  const back = page.getByRole("button", { name: "Browse machines", exact: true });
  if (await back.isVisible()) await back.click();
  else await page.locator("#machines-tab").click();
}

export async function newMachineTab(page, kind) {
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menuitem", { name: kind === "files" ? "Files" : "Terminal", exact: true }).click();
}
