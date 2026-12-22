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
  await expect(page.locator(".machine-tab").first()).toHaveCSS("font-family", /^"Inter Variable",/);
  await expect(page.getByRole("tab", { name: "Overview", exact: true }).locator(".icon-machines")).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(page.locator("#machine-overview #machine-default-directory")).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "tmux target" })).toBeVisible();
  await expect(page.locator("#machine-overview .select-control-trigger")).toHaveCount(0);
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
  await page.locator('.machine-tab-item [role="tab"]').press("ArrowLeft");
  await expect(page.locator("#machine-overview-tab")).toBeFocused();
  await page.locator("#machine-overview-tab").press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Files", exact: true })).toBeFocused();
  await newMachineTab(page, "files");
  await expect(page.getByRole("tab", { name: "Files", exact: true })).toHaveCount(2);
  expect(await page.locator(".machine-tab-item [role=tab]").allTextContents()).toEqual(["Files", "Files"]);
  const ids = await page.locator(".machine-tab-item").evaluateAll(items => items.map(item => item.dataset.tabId));
  expect(new Set(ids).size).toBe(2);
  await page.locator(".machine-tab-item[data-active=true] .machine-tab-close").click();
  await expect(page.getByRole("tab", { name: "Files", exact: true })).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const width of [1440, 390, 320]) test(`machine overview supports inline editing at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await login(page);
  await page.locator("#machines-tab").click();
  await openMachine(page, MACHINE);
  const heading = page.getByRole("heading", { name: MACHINE_HOSTNAME, exact: true });
  await expect(heading).toBeVisible();
  const copy = page.locator("#machine-overview .overview-copy");
  await expect(copy).toBeInViewport({ ratio: 1 });
  expect(await copy.evaluate(button => button.previousElementSibling.getBoundingClientRect().right <= button.getBoundingClientRect().left)).toBe(true);
  const isolated = page.getByRole("radio", { name: "New isolated session" });
  await expect(isolated).toBeChecked();
  const directory = page.getByLabel("Default directory", { exact: true });
  const background = await directory.evaluate(el => getComputedStyle(el).backgroundColor);
  await directory.fill("/workspace/custom");
  await expect(directory).toHaveCSS("background-color", background);
  await expect(directory).toHaveCSS("outline-width", "0px");
  await expect(directory).toHaveCSS("box-shadow", "none");
  await expect(directory).toHaveCSS("border-top-width", "1px");
  await expect(directory).toHaveCSS("text-align", /^(start|left)$/);
  await page.screenshot({ path: info.outputPath("directory-focus.png"), fullPage: true });
  const hidden = page.getByRole("switch", { name: "Show hidden files" });
  await expect(hidden).toBeChecked();
  await hidden.uncheck();
  const increase = page.getByRole("button", { name: "Increase terminal font size" });
  await increase.click();
  await expect(page.locator("#terminal-font-size")).toHaveText("15 px");
  await increase.click();
  await expect(increase).toBeDisabled();
  await page.getByRole("button", { name: "Decrease terminal font size" }).click();
  await openMachine(page, OTHER_MACHINE);
  await expect(page.getByLabel("Default directory", { exact: true })).toHaveValue("");
  await openMachine(page, MACHINE);
  await expect(page.getByLabel("Default directory", { exact: true })).toHaveValue("/workspace/custom");
  await expect(page.getByLabel("Show hidden files")).not.toBeChecked();
  await expect(page.locator("#terminal-font-size")).toHaveText("15 px");
  await isolated.press("ArrowRight");
  await page.getByLabel("Target session", { exact: true }).fill("workspace");
  for (const label of ["Socket name", "Target session"]) {
    const field = page.getByLabel(label, { exact: true });
    await expect(field).toHaveCSS("border-top-width", "1px");
    await expect(field).toHaveCSS("text-align", /^(start|left)$/);
    await expect(field).toHaveCSS("outline-width", "0px");
  }
  await expect(page.getByRole("button", { name: "Save launch settings" })).toHaveCount(0);
  expect(await page.locator("#machine-overview").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("machine-settings.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("radio", { name: "Herdr" }).check();
  await expect(page.locator("#machine-overview .tmux-target-fields")).toHaveCount(0);
  await page.getByRole("radio", { name: "tmux", exact: true }).check();
  await expect(page.getByLabel("Target session", { exact: true })).toHaveValue("workspace");
});

for (const width of [1440, 390]) test(`slow machine reads leave the settings in place at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 940 });
  await page.emulateMedia({ colorScheme: "dark" });
  await login(page);
  const details = Promise.withResolvers(), launch = Promise.withResolvers();
  await page.route("**/api/machines/*/workspace", async route => {
    const operation = route.request().postDataJSON().operation;
    if (operation === "info") await details.promise;
    if (operation === "session-capabilities") await launch.promise;
    await route.continue();
  });
  await openMachine(page, MACHINE);
  const overview = page.locator("#machine-overview");
  const positions = () => overview.locator(".machine-preference, .machine-launch-settings h3, .launch-choices").evaluateAll(
    items => items.slice(0, 5).map(item => item.getBoundingClientRect().top));
  try {
    await expect(overview.locator(".machine-summary")).toHaveAttribute("aria-busy", "true");
    await expect(overview.getByRole("radio", { name: "Herdr" })).toBeDisabled();
    await expect(overview.locator(".list-loading")).toHaveCount(0);
    const initial = await positions();
    await overview.locator("#machine-default-directory").fill("/workspace");
    await page.screenshot({ path: info.outputPath("machine-pending.png") });
    details.resolve();
    await expect(overview.locator(".machine-summary")).toHaveAttribute("aria-busy", "false");
    expect(await positions()).toEqual(initial);
    launch.resolve();
    await expect(overview.getByRole("radio", { name: "tmux", exact: true })).toBeChecked();
    expect(await positions()).toEqual(initial);
    await expect(overview.locator("#machine-default-directory")).toHaveValue("/workspace");
    await expect(overview.locator("#machine-default-directory")).toBeFocused();
  } finally { details.resolve(); launch.resolve(); }
});

test("returning to a machine shows its own overview and launch settings before fresh replies", async ({ page }) => {
  await login(page);
  await openMachine(page, MACHINE);
  const summary = page.locator(".machine-summary");
  const settings = page.locator(".session-launch-settings");
  const root = summary.locator("dt", { hasText: "Browse root" }).locator("+ dd");
  await expect(summary).toHaveAttribute("aria-busy", "false");
  const original = await root.textContent();
  await page.getByRole("radio", { name: "Shared tmux session" }).check();
  await expect(settings).toHaveAttribute("aria-busy", "false");
  await openMachine(page, OTHER_MACHINE);
  await expect(summary).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("radio", { name: "New isolated session" })).toBeChecked();
  const held = Promise.withResolvers();
  await page.route("**/api/machines/*/workspace", async route => {
    const response = await route.fetch();
    const data = await response.json();
    await held.promise;
    await route.fulfill({ response, json: data.operation === "info" ? { ...data, root: "/updated" } : data });
  });
  try {
    await openMachine(page, MACHINE);
    await expect(summary).toHaveAttribute("aria-busy", "true");
    await expect(root).toBeVisible();
    await expect(root).toHaveText(original);
    await expect(page.getByRole("radio", { name: "Shared tmux session" })).toBeChecked();
    await expect(settings).toHaveAttribute("aria-busy", "true");
    await expect(page.getByRole("button", { name: "New tab" })).toBeDisabled();
  } finally { held.resolve(); }
  await expect(root).toHaveText("/updated");
  await expect(settings).toHaveAttribute("aria-busy", "false");
});

test("queued launch edits stay with their machine and use the confirmed revision", async ({ page }) => {
  await login(page);
  const first = Promise.withResolvers(), writes = [];
  await page.route("**/api/machines/*/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "session-launch-settings") {
      writes.push({ url: route.request().url(), settings: query.settings });
      if (writes.length === 1) await first.promise;
    }
    await route.continue();
  });
  await openMachine(page, MACHINE);
  await page.getByRole("radio", { name: "Shared tmux session" }).check();
  const session = page.getByLabel("Target session", { exact: true });
  await session.fill("edited");
  await session.press("Enter");
  await expect(page.locator(".session-launch-settings")).toHaveAttribute("aria-busy", "true");
  await expect(page.locator(".session-launch-settings")).not.toContainText("Saving");
  await expect(page.locator("#toast")).toBeHidden();
  await openMachine(page, OTHER_MACHINE);
  await expect(page.getByRole("radio", { name: "New isolated session" })).toBeChecked();
  expect(writes).toHaveLength(1);
  first.resolve();
  await openMachine(page, MACHINE);
  await expect(session).toHaveValue("edited");
  await expect(page.locator("#toast")).toBeHidden();
  expect(writes).toHaveLength(2);
  expect(writes[1].url).toBe(writes[0].url);
  expect(writes[1].settings.revision).toBe(writes[0].settings.revision + 1);
});

test("launch settings require a reload after a conflicting edit", async ({ page }) => {
  await login(page);
  await page.route("**/api/machines/*/workspace", route => route.request().postDataJSON()?.operation === "session-launch-settings"
    ? route.fulfill({ status: 409, json: { error: "Launch settings changed" } }) : route.continue());
  await openMachine(page, MACHINE);
  const launcher = page.getByRole("radio", { name: "Herdr" });
  await launcher.check();
  await expect(page.locator(".session-launch-settings [role=alert]")).toContainText("changed elsewhere");
  await expect(page.locator("#toast")).toContainText("changed elsewhere");
  await expect(launcher).toBeDisabled();
  const held = Promise.withResolvers();
  await page.route("**/api/machines/*/workspace", async route => { await held.promise; await route.continue(); }, { times: 1 });
  try {
    await page.getByRole("button", { name: "Reload launch settings" }).click();
    await expect(launcher).not.toBeChecked();
    await expect(page.getByRole("radio", { name: "tmux", exact: true })).not.toBeChecked();
  } finally { held.resolve(); }
  await expect(launcher).toBeEnabled();
  await expect(page.getByRole("radio", { name: "tmux", exact: true })).toBeChecked();
});

test("offline machines never display launch settings from the previous machine", async ({ page, request }) => {
  await login(page);
  await openMachine(page, OTHER_MACHINE);
  await expect(page.locator(".session-launch-settings .tmux-target-fields")).toBeVisible();
  await openMachine(page, MACHINE);
  await expect(page.locator(".session-launch-settings .tmux-target-fields")).toBeVisible();
  const response = await request.post(`${CONTROL_URL}/machine`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { id: OTHER_MACHINE, connected: false } });
  expect(response.ok()).toBe(true);
  await expect(page.locator(`.machine-row[data-machine-id="${OTHER_MACHINE}"]`)).toHaveAttribute("data-connected", "false");
  await openMachine(page, OTHER_MACHINE);
  await expect(page.locator("#machine-overview .machine-target-status")).toHaveText("Offline");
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
  await expect(page.locator("#machine-overview").getByLabel("Machine alias")).toHaveValue("review-node");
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
