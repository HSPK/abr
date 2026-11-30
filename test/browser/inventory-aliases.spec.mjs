import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, MACHINE, OTHER_MACHINE, MACHINE_HOSTNAME, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openMachine } from "./panels.mjs";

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
  await expect(page.locator("#inventory-alias-name")).toBeFocused();
  await expect(page.locator("#inventory-alias-dialog .field-help, #inventory-alias-dialog .dialog-target")).toHaveCount(0);
}
async function save(page, name) {
  await page.locator("#inventory-alias-name").fill(name);
  await page.locator("#inventory-alias-dialog").getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("#inventory-alias-dialog")).toHaveCount(0);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("long project and machine names stay on one row with a shared right edge on desktop and mobile", async ({ page, request }, testInfo) => {
  await control(request, "session", { id: PAYMENTS, patch: { cwd: "/home/developer/very-long-workspace-folder/projects/abr" } });
  await control(request, "session", { id: DOCS, patch: { cwd: "/datadisk/another-very-long-workspace-folder/abr" } });
  await control(request, "machine", { id: MACHINE, connected: true, hostname: "machine-with-an-extremely-long-hostname-1401" });
  await login(page);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    if (width <= 820 && !await page.locator("#session-panel").evaluate(element => element.classList.contains("is-open"))) {
      await page.locator("#sessions-tab").click();
    }
    await expect(page.locator(".project-heading").first()).toBeInViewport({ ratio: 1 });
    const rows = await page.locator(".project-identity").evaluateAll(items => items.map(item => {
      const rect = element => {
        const { top, right, bottom, height, width } = element.getBoundingClientRect();
        return { top, right, bottom, height, width };
      };
      const name = item.querySelector(".project-name"), machine = item.querySelector(".project-machine");
      return { name: rect(name), machine: rect(machine), heading: rect(item.closest(".project-heading")),
        nameStyle: getComputedStyle(name).whiteSpace, machineAlign: getComputedStyle(machine).textAlign, machineFont: getComputedStyle(machine).fontFamily,
        overflow: item.closest(".project-heading").scrollWidth > item.closest(".project-heading").clientWidth };
    }));
    expect(rows.length).toBe(3);
    for (const row of rows) {
      expect(row.nameStyle).toBe("nowrap");
      expect(row.machineAlign).toBe("right");
      expect(row.machineFont).toContain("IBM Plex Mono");
      expect(row.name.width).toBeGreaterThan(0);
      expect(row.machine.width).toBeGreaterThan(0);
      expect(row.name.height).toBeLessThanOrEqual(20);
      expect(Math.abs((row.name.top + row.name.bottom) / 2 - (row.machine.top + row.machine.bottom) / 2)).toBeLessThan(1);
      expect(row.heading.height).toBeLessThanOrEqual(width > 820 ? 36 : 44);
      expect(row.overflow).toBe(false);
    }
    expect(Math.max(...rows.map(row => row.machine.right)) - Math.min(...rows.map(row => row.machine.right))).toBeLessThan(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`project-labels-${width}.png`), animations: "disabled" });
  }
});

for (const width of [1440, 390, 320]) test(`short aliases release label space in both directions at ${width}px`, async ({ page, request }, info) => {
  const cwd = "/workspace/a-project-name-that-needs-the-entire-row";
  await page.setViewportSize({ width, height: 900 });
  await control(request, "session", { id: DOCS, patch: { cwd } });
  await control(request, "machine", { id: MACHINE, connected: true, hostname: "machine-with-an-extremely-long-hostname-1401" });
  await login(page);
  if (width <= 820 && !await page.locator("#session-panel").evaluate(element => element.classList.contains("is-open"))) {
    await page.locator("#sessions-tab").click();
  }
  const group = project(page, MACHINE, cwd);
  const measure = () => group.locator(".project-identity").evaluate(element => {
    const name = element.querySelector(".project-name"), machine = element.querySelector(".project-machine");
    const range = document.createRange();
    const textWidth = target => { range.selectNodeContents(target); return range.getBoundingClientRect().width; };
    return { name: name.getBoundingClientRect().width, machine: machine.getBoundingClientRect().width,
      nameText: textWidth(name), machineText: textWidth(machine), right: machine.getBoundingClientRect().right,
      overflow: element.scrollWidth > element.clientWidth };
  });
  const original = await measure();
  await edit(page, group.locator(".project-toggle"), "Set machine alias");
  await save(page, "PC");
  const shortMachine = await measure();
  expect(shortMachine.machine).toBeLessThanOrEqual(shortMachine.machineText + 1);
  expect(shortMachine.name).toBeGreaterThan(original.name + 30);
  expect(Math.abs(shortMachine.right - original.right)).toBeLessThan(1);
  await edit(page, group.locator(".project-toggle"), "Set machine alias");
  await save(page, "");
  await edit(page, group.locator(".project-toggle"), "Set project alias");
  await save(page, "App");
  const shortProject = await measure();
  expect(shortProject.name).toBeLessThanOrEqual(shortProject.nameText + 1);
  expect(shortProject.machine).toBeGreaterThan(original.machine + 30);
  expect(Math.abs(shortProject.right - original.right)).toBeLessThan(1);
  expect(shortMachine.overflow || shortProject.overflow).toBe(false);
  await page.screenshot({ path: info.outputPath("short-project-alias.png"), animations: "disabled" });
});

test("project and machine aliases persist across browsers without retargeting drafts or changing native identities", async ({ page, browser, request }) => {
  await control(request, "session", { id: `${OTHER_MACHINE}:extension:archive`, patch: { cwd: "/workspace/docs" } });
  await login(page);
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this Payments draft.");
  const docs = project(page, MACHINE, "/workspace/docs");
  await edit(page, docs.locator(".project-toggle"), "Set project alias");
  await save(page, "Docs <review>");
  await expect(docs.locator(".project-name")).toHaveText("Docs <review>");
  await expect(docs.locator("review")).toHaveCount(0);
  await expect(project(page, OTHER_MACHINE, "/workspace/docs").locator(".project-name")).toHaveText("docs");
  await edit(page, docs.locator(".project-toggle"), "Set machine alias");
  await save(page, "Desk");
  await expect(page.locator(`.project-group[data-machine-id="${MACHINE}"] .project-machine`)).toHaveText(["Desk", "Desk"]);
  await expect(page.locator("#message")).toHaveValue("Keep this Payments draft.");
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await login(other);
    await expect(project(other, MACHINE, "/workspace/docs").locator(".project-name")).toHaveText("Docs <review>");
    await expect(project(other, MACHINE, "/workspace/docs").locator(".project-machine")).toHaveText("Desk");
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
  const machine = page.locator(`.machine-row[data-machine-id="${MACHINE}"]`);
  await expect(machine.locator(".machine-name")).toHaveText("Desk");
  await page.locator("#machine-search").fill("Desk");
  await expect(page.locator(".machine-row")).toHaveCount(1);
  await edit(page, machine.locator(".machine-select"), "Set machine alias");
  await save(page, "");
  await page.locator("#machine-search").fill("");
  await expect(machine.locator(".machine-name")).toHaveText(MACHINE_HOSTNAME);
  await page.locator("#sessions-tab").click();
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
  await other.locator("#inventory-alias-name").fill("Stale alias");
  await other.locator("#inventory-alias-dialog").getByRole("button", { name: "Save", exact: true }).click();
  await expect(other.locator("#inventory-alias-dialog [role=alert]")).toContainText("Reload");
  await expect(other.locator("#inventory-alias-dialog").getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await other.getByRole("button", { name: "Reload latest", exact: true }).click();
  await expect(other.locator("#inventory-alias-name")).toHaveValue("First alias");
  await save(other, "Updated alias");
  await expect(project(page, MACHINE, "/workspace/docs").locator(".project-name")).toHaveText("Updated alias");
  await other.close();
});

for (const width of [1440, 390]) test.describe(`machine alias at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: width < 820 });
  test("machine menu saves and restores an alias without extra descriptions", async ({ page }, testInfo) => {
    await login(page);
    await page.locator("#machines-tab").click();
    const machine = page.locator(`.machine-row[data-machine-id="${MACHINE}"]`);
    await edit(page, machine.locator(".machine-select"), "Set machine alias");
    await expect(page.locator("#inventory-alias-name")).toHaveAttribute("placeholder", MACHINE_HOSTNAME);
    await page.screenshot({ path: testInfo.outputPath("machine-alias-dialog.png"), animations: "disabled" });
    await save(page, "Desk");
    await expect(machine.locator(".machine-name")).toHaveText("Desk");
    const summary = page.getByRole("definition");
    const field = label => page.locator("#machine-overview .machine-summary > div")
      .filter({ has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) }).locator("dd");
    await openMachine(page, MACHINE);
    await expect(field("Alias")).toHaveText("Desk");
    await expect(field("Hostname")).toHaveText(MACHINE_HOSTNAME);
    await expect(summary.filter({ hasText: MACHINE_HOSTNAME })).toHaveCount(1);
    await page.screenshot({ path: testInfo.outputPath("machine-alias-hostname.png"), animations: "disabled" });
    await page.reload();
    await expect(machine.locator(".machine-name")).toHaveText("Desk");
    await edit(page, machine.locator(".machine-select"), "Set machine alias");
    await expect(page.locator("#inventory-alias-name")).toHaveValue("Desk");
    await save(page, "");
    await expect(machine.locator(".machine-name")).toHaveText(MACHINE_HOSTNAME);
    await openMachine(page, MACHINE);
    await expect(field("Alias")).toHaveText("—");
    await expect(field("Hostname")).toHaveText(MACHINE_HOSTNAME);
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
    await page.locator("#inventory-alias-name").fill("Late saved alias");
    await page.locator("#inventory-alias-dialog").getByRole("button", { name: "Save", exact: true }).click();
    await pending;
    await page.getByRole("button", { name: "Close Project alias", exact: true }).click();
    await edit(page, toggle, "Set project alias");
    await page.locator("#inventory-alias-name").fill("New unsaved alias");
    const response = page.waitForResponse("**/api/inventory-aliases");
    release();
    await response;
    await expect(docs.locator(".project-name")).toHaveText("Late saved alias");
    await expect(page.locator("#inventory-alias-name")).toHaveValue("New unsaved alias");
    await expect(page.locator("#inventory-alias-name")).toBeEnabled();
  } finally { release(); }
});

test.describe("touch alias editing", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("long-press project menu edits an alias without changing the open conversation", async ({ page }) => {
    await login(page);
    const toggle = project(page, MACHINE, "/workspace/docs").locator(".project-toggle");
    const box = await toggle.boundingBox();
    expect(box).not.toBeNull();
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 40, y: box.y + box.height / 2 }] });
      await expect(page.getByRole("menuitem", { name: "Set project alias", exact: true })).toBeVisible();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.getByRole("menuitem", { name: "Set project alias", exact: true }).tap();
      await expect(page.locator("#inventory-alias-name")).toBeFocused();
      await save(page, "Mobile docs");
      await expect(project(page, MACHINE, "/workspace/docs").locator(".project-name")).toHaveText("Mobile docs");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { await cdp.detach(); }
  });
});
