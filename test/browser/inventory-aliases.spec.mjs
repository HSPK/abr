import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, MACHINE, OTHER_MACHINE, MACHINE_HOSTNAME, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openMachine, openSidebar, showMachineList } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
}
function project(page, machineId, cwd) {
  return page.locator(`.project-group[data-machine-id="${machineId}"][data-project="${cwd}"]`);
}
async function edit(page, target, action) {
  await target.click({ button: "right" });
  await page.getByRole("menuitem", { name: action, exact: true }).click();
  await expect(page.locator("#session-panel .alias-input")).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}
async function save(page, name) {
  const inline = page.locator("#session-panel .alias-input");
  await inline.fill(name);
  await inline.press("Enter");
  await expect(inline).toHaveCount(0);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("folder colors follow the exact project across browsers and can be reset on mobile", async ({ page, browser, request }) => {
  const cwd = "/workspace/docs";
  await control(request, "session", { id: `${OTHER_MACHINE}:extension:archive`, patch: { cwd } });
  await login(page);
  const docs = project(page, MACHINE, cwd), other = project(page, OTHER_MACHINE, cwd);
  const toggle = docs.locator(".project-toggle"), icon = docs.locator(".project-leading svg").first();
  const original = await icon.evaluate(el => getComputedStyle(el).color);
  await toggle.click({ button: "right" });
  const palette = page.getByRole("group", { name: "Folder color", exact: true });
  await expect(palette).toHaveText("");
  await expect(palette.locator("[title]")).toHaveCount(0);
  const selected = palette.getByRole("menuitemradio", { name: "Default folder color" });
  await expect(selected).toBeChecked();
  await expect(selected.locator(".icon-check")).toBeVisible();
  await expect(selected.locator(".folder-color-dot")).toHaveCSS("background-color", original);
  const blue = palette.getByRole("menuitemradio", { name: "Blue folder color" });
  const swatch = await blue.locator(".folder-color-dot").evaluate(el => getComputedStyle(el).backgroundColor);
  expect(swatch).not.toBe(original);
  await blue.click();
  await expect(icon).toHaveCSS("color", swatch);
  await expect(other.locator(".project-leading svg").first()).toHaveCSS("color", original);
  await toggle.click();
  await expect(icon).toHaveCSS("color", swatch);
  await page.reload();
  await expect(icon).toHaveCSS("color", swatch);
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: "dark" });
  try {
    const tab = await mobile.newPage(); await login(tab);
    const row = project(tab, MACHINE, cwd).locator(".project-toggle");
    await row.focus(); await row.press("Shift+F10");
    const active = tab.getByRole("menuitemradio", { name: "Blue folder color" });
    await expect(active).toBeChecked();
    await expect(active.locator(".icon-check")).toBeVisible();
    await expect(tab.getByRole("menuitemradio", { name: "Purple folder color" })).toBeInViewport({ ratio: 1 });
    await tab.getByRole("menuitemradio", { name: "Default folder color" }).tap();
    await expect(icon).toHaveCSS("color", original);
  } finally { await mobile.close(); }
});

test("long project names stay on one row without machine names on desktop and mobile", async ({ page, request }, testInfo) => {
  await control(request, "session", { id: PAYMENTS, patch: { cwd: "/home/developer/very-long-workspace-folder/projects/abr" } });
  await control(request, "session", { id: DOCS, patch: { cwd: "/datadisk/another-very-long-workspace-folder/abr" } });
  await control(request, "machine", { id: MACHINE, connected: true, hostname: "machine-with-an-extremely-long-hostname-1401" });
  await login(page);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator("html")).toHaveAttribute("data-compact", String(width <= 820));
    await openSidebar(page);
    await expect(page.locator(".project-heading").first()).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#session-list")).not.toContainText("machine-with-an-extremely-long-hostname-1401");
    const rows = await page.locator(".project-open").evaluateAll(items => items.map(item => {
      const name = item.querySelector(".project-name");
      return { nameStyle: getComputedStyle(name).whiteSpace, height: name.offsetHeight, width: name.offsetWidth,
        rowHeight: item.offsetHeight, overflow: item.scrollWidth > item.clientWidth };
    }));
    expect(rows.length).toBe(3);
    for (const row of rows) {
      expect(row.nameStyle).toBe("nowrap");
      expect(row.width).toBeGreaterThan(0);
      expect(row.height).toBeLessThanOrEqual(20);
      expect(row.rowHeight).toBeLessThanOrEqual(width > 820 ? 36 : 44);
      expect(row.overflow).toBe(false);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`project-labels-${width}.png`), animations: "disabled" });
  }
});

test("project and machine aliases persist across browsers without retargeting drafts or changing native identities", async ({ page, browser, request }) => {
  await control(request, "session", { id: `${OTHER_MACHINE}:extension:archive`, patch: { cwd: "/workspace/docs" } });
  await login(page);
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this Payments draft.");
  const docs = project(page, MACHINE, "/workspace/docs");
  await edit(page, docs.locator(".project-toggle"), "Set project alias");
  await expect(docs.locator(".project-rename input")).toHaveValue("docs");
  await save(page, "Docs <review>");
  await expect(docs.locator(".project-name")).toHaveText("Docs <review>");
  await expect(docs.locator("review")).toHaveCount(0);
  await expect(project(page, OTHER_MACHINE, "/workspace/docs").locator(".project-name")).toHaveText("docs");
  await docs.locator(".project-toggle").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Set project alias" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Set machine alias" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.locator("#machines-tab").click();
  const machine = page.locator(`.machine-row[data-machine-id="${MACHINE}"]`);
  await edit(page, machine.locator(".machine-select"), "Set machine alias");
  await save(page, "Desk");
  await page.locator("#machines-tab").click();
  await expect(page.locator("#session-list")).not.toContainText("Desk");
  await expect(page.locator("#message")).toHaveValue("Keep this Payments draft.");
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await login(other);
    await expect(project(other, MACHINE, "/workspace/docs").locator(".project-name")).toHaveText("Docs <review>");
    await expect(project(other, MACHINE, "/workspace/docs").locator(".project-open")).not.toContainText("Desk");
  } finally { await otherContext.close(); }
  for (const [query, count] of [["Docs <review>", 1], ["Desk", 2], [MACHINE_HOSTNAME, 2]]) {
    await page.locator("#session-search").fill(query);
    await expect(page.locator(".session-card")).toHaveCount(count);
  }
  await page.locator("#session-search").fill("");
  await page.reload();
  await expect(docs.locator(".project-name")).toHaveText("Docs <review>");
  await expect(page.locator("#message")).toHaveValue("Keep this Payments draft.");
  await page.locator("#machines-tab").click();
  await expect(machine.locator(".machine-name")).toHaveText("Desk");
  await page.locator("#machine-search").fill("Desk");
  await expect(page.locator(".machine-row")).toHaveCount(1);
  await edit(page, machine.locator(".machine-select"), "Set machine alias");
  await save(page, "");
  await page.locator("#machine-search").fill("");
  await expect(machine.locator(".machine-name")).toHaveText(MACHINE_HOSTNAME);
  await page.locator("#machines-tab").click();
  await edit(page, docs.locator(".project-toggle"), "Set project alias");
  await save(page, "");
  await expect(docs.locator(".project-name")).toHaveText("docs");
  const inventory = await (await page.request.get("/api/sessions")).json();
  expect(inventory.sessions.find(item => item.id === DOCS).cwd).toBe("/workspace/docs");
  expect(inventory.machines.find(item => item.id === MACHINE).hostname).toBe(MACHINE_HOSTNAME);
});

test("concurrent alias edits require explicit reload before overwriting a newer browser", async ({ page, context }) => {
  await login(page);
  const other = await context.newPage();
  await other.goto("/");
  await expect(other.locator("#app")).toBeVisible();
  await edit(page, project(page, MACHINE, "/workspace/docs").locator(".project-toggle"), "Set project alias");
  await edit(other, project(other, MACHINE, "/workspace/docs").locator(".project-toggle"), "Set project alias");
  await save(page, "First alias");
  const input = other.locator(".project-rename input");
  await input.fill("Stale alias");
  await input.press("Enter");
  await expect(other.locator(".project-rename [role=alert]")).toContainText("Reload");
  await expect(input).not.toBeEditable();
  await other.getByRole("button", { name: "Reload latest", exact: true }).click();
  await edit(other, project(other, MACHINE, "/workspace/docs").locator(".project-toggle"), "Set project alias");
  await expect(input).toHaveValue("First alias");
  await save(other, "Updated alias");
  await expect(project(page, MACHINE, "/workspace/docs").locator(".project-name")).toHaveText("Updated alias");
  await other.close();
});

for (const width of [1440, 390]) test.describe(`machine alias at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: width < 820 });
  test("machine aliases edit in place in the sidebar and overview", async ({ page }, testInfo) => {
    await login(page);
    await page.locator("#machines-tab").click();
    const machine = page.locator(`.machine-row[data-machine-id="${MACHINE}"]`);
    await edit(page, machine.locator(".machine-select"), "Set machine alias");
    await expect(machine.getByLabel("Machine alias")).toHaveValue(MACHINE_HOSTNAME);
    await page.screenshot({ path: testInfo.outputPath("machine-alias-inline.png"), animations: "disabled" });
    await save(page, "Desk");
    await expect(machine.locator(".machine-name")).toHaveText("Desk");
    const heading = page.locator("#machine-overview .machine-heading");
    await openMachine(page, MACHINE);
    const alias = heading.getByLabel("Machine alias");
    await expect(alias).toHaveValue("Desk");
    const hostname = page.locator(".machine-summary dt", { hasText: "Hostname" }).locator("+ dd");
    await expect(hostname).toHaveText(MACHINE_HOSTNAME);
    await expect(alias).toHaveCSS("border-width", "0px");
    await alias.fill("Discard");
    await expect(alias).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await alias.press("Escape");
    await expect(alias).toHaveValue("Desk");
    await alias.fill("Main desk");
    await alias.blur();
    await expect(heading.getByRole("heading", { name: "Main desk" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("machine-alias-hostname.png"), animations: "disabled" });
    await page.reload();
    await expect(page.locator("#machines-page")).toBeVisible();
    await showMachineList(page);
    await expect(machine.locator(".machine-name")).toHaveText("Main desk");
    await edit(page, machine.locator(".machine-select"), "Set machine alias");
    await expect(machine.getByLabel("Machine alias")).toHaveValue("Main desk");
    await save(page, "");
    await expect(machine.locator(".machine-name")).toHaveText(MACHINE_HOSTNAME);
    await openMachine(page, MACHINE);
    await expect(alias).toHaveValue(MACHINE_HOSTNAME);
    await expect(hostname).toHaveText(MACHINE_HOSTNAME);
  });
});

test("a late save cannot close or overwrite a reopened alias editor", async ({ page }) => {
  await login(page);
  const docs = project(page, MACHINE, "/workspace/docs"), toggle = docs.locator(".project-toggle");
  await edit(page, toggle, "Set project alias");
  await save(page, "Original alias");
  let release, started;
  const held = new Promise(resolve => { release = resolve; }), pending = new Promise(resolve => { started = resolve; });
  await page.route("**/api/inventory-aliases", async route => { started(); await held; await route.continue(); });
  try {
    await edit(page, toggle, "Set project alias");
    const input = docs.locator(".project-rename input");
    await input.fill("Late saved alias");
    await input.press("Enter");
    await pending;
    await input.press("Escape");
    await edit(page, toggle, "Set project alias");
    await input.fill("New unsaved alias");
    const response = page.waitForResponse("**/api/inventory-aliases");
    release();
    await response;
    await expect(input).toHaveValue("New unsaved alias");
    await expect(input).toBeEditable();
    await input.press("Escape");
    await expect(docs.locator(".project-name")).toHaveText("Late saved alias");
  } finally { release(); }
});

test.describe("touch alias editing", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("long-press project menu edits an alias without changing the open conversation", async ({ page }) => {
    await login(page);
    const toggle = project(page, MACHINE, "/workspace/docs").locator(".project-open");
    await expect(page.locator("#session-panel")).toHaveCSS("transform", "none");
    await toggle.tap({ trial: true });
    const box = await toggle.boundingBox();
    expect(box).not.toBeNull();
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 40, y: box.y + box.height / 2 }] });
      await expect(page.getByRole("menuitem", { name: "Set project alias", exact: true })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Set machine alias", exact: true })).toHaveCount(0);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.getByRole("menuitem", { name: "Set project alias", exact: true }).tap();
      await expect(page.locator(".project-rename input")).toBeFocused();
      await save(page, "Mobile docs");
      await expect(project(page, MACHINE, "/workspace/docs").locator(".project-name")).toHaveText("Mobile docs");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { await cdp.detach(); }
  });
});
