import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, expandSessionProjects } from "./fixtures.mjs";
import { openSidebar, openLaunchDialog } from "./panels.mjs";

async function openForm(page, request) {
  const reset = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect(reset.ok()).toBe(true);
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Do not change this draft");
  await openSidebar(page);
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
  await openLaunchDialog(page);
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
}
async function setup(page, request) {
  await openForm(page, request);
  await page.locator("#new-session-launcher").click();
  await page.getByRole("option", { name: "Herdr", exact: true }).click();
  await expect(page.locator("#herdr-space")).toBeEnabled();
}
async function reopenHerdr(page) {
  for (const name of ["tmux", "Herdr"]) {
    await page.locator("#new-session-launcher").click();
    await page.getByRole("option", { name, exact: true }).click();
  }
  await expect(page.locator("#herdr-session")).toBeEnabled();
  await expect(page.locator("#herdr-space")).toBeEnabled();
}
test.describe("phone launch dropdowns", () => {
  test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });
  test("options stay inside the dialog and remain tappable when the viewport shrinks", async ({ page, request }) => {
    await openForm(page, request);
    const dialog = page.locator("#new-session-dialog");
    const launcher = dialog.locator("#new-session-launcher");
    await launcher.tap();
    const herdr = dialog.getByRole("option", { name: "Herdr", exact: true });
    await expect(herdr).toBeInViewport();
    await page.setViewportSize({ width: 390, height: 430 });
    await herdr.tap();
    await expect(launcher).toHaveText("Herdr");
    await expect(dialog.locator("#herdr-session")).toBeEnabled();
    const search = dialog.getByRole("combobox", { name: "Project" });
    await search.evaluate(input => input.addEventListener("focus", () => input.dataset.focused = "yes"));
    await dialog.getByRole("button", { name: "Show project options" }).tap();
    const project = dialog.getByRole("option").first();
    await expect(project).toBeVisible();
    await expect(search).not.toBeFocused();
    await project.tap();
    await expect(dialog.getByRole("listbox")).toHaveCount(0);
    await expect(search).not.toHaveAttribute("data-focused", "yes");
    await search.tap();
    await expect(search).toBeFocused();
    await expect(dialog).toBeVisible();
  });
});
for (const width of [1440, 390, 320]) {
  test(`compact Herdr creation names the tab automatically for a custom Space at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 900 }); await setup(page, request);
    await expect(page.locator("#herdr-session")).toHaveText("Default session");
    await expect(page.locator(".herdr-target-fields .icon-refresh, .herdr-target-fields .field-help")).toHaveCount(0);
    await expect(page.locator("#herdr-session-name")).toHaveCount(0);
    await page.locator("#herdr-space-name").fill("Feature work");
    await expect(page.getByLabel("Tab name", { exact: true })).toHaveCount(0);
    const directory = page.locator("#new-session-directory");
    await directory.fill(await directory.getAttribute("placeholder"));
    const dialog = page.getByRole("dialog", { name: "New session", exact: true });
    const geometry = await dialog.evaluate(element => {
      const machine = element.querySelector("#new-session-machine").getBoundingClientRect();
      const launch = element.querySelector("#new-session-launcher").getBoundingClientRect();
      return { overflow: element.scrollWidth > element.clientWidth, machine: machine.y, launcher: launch.y, height: element.getBoundingClientRect().height };
    });
    expect(geometry.overflow).toBe(false); expect(geometry.machine).toBe(geometry.launcher);
    expect(geometry.height).toBeLessThan(600);
    const spaces = await page.locator("#herdr-space").boundingBox(), name = await page.locator("#herdr-space-name").boundingBox();
    expect(Math.abs(spaces.y - name.y)).toBeLessThan(3);
    await page.screenshot({ path: info.outputPath("herdr-new-space.png"), animations: "disabled" });
    const posted = page.waitForRequest(request => request.postDataJSON()?.operation === "session-open");
    await page.getByRole("button", { name: "Create session", exact: true }).click();
    const query = (await posted).postDataJSON();
    expect(query.herdr).toEqual({ session: "", space: { mode: "new", name: "Feature work" }, tab: `New session · ${query.id.slice(0, 8)}` });
    await expect(dialog).toBeHidden();
    await openSidebar(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#message")).toHaveValue("Do not change this draft");
  });
}
test("project defaults follow the directory, prefer a unique Space and preserve manual choices", async ({ page, request }) => {
  await setup(page, request);
  const directory = page.locator("#new-session-directory");
  await expect(page.locator("#herdr-space-name")).toHaveValue("payments-api");
  await directory.fill("/workspace/Development");
  await expect(page.locator("#herdr-space")).toHaveText("Development");
  await directory.fill("/workspace/docs");
  await expect(page.locator("#herdr-space-name")).toHaveValue("docs");
  await page.locator("#herdr-space-name").fill("My work");
  await directory.fill("/workspace/Review");
  await reopenHerdr(page);
  await expect(page.locator("#herdr-space-name")).toHaveValue("My work");
});
test("a named session's exact selected Space and tab label are submitted without new-space creation", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#herdr-session").click(); await page.getByRole("option", { name: "dev", exact: true }).click();
  await expect(page.locator("#herdr-space")).toBeEnabled();
  await page.locator("#herdr-space").click(); await page.getByRole("option", { name: "Research", exact: true }).click();
  await expect(page.locator("#herdr-space-name")).toHaveCount(0);
  const posted = page.waitForRequest(request => request.postDataJSON()?.operation === "session-open");
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  const query = (await posted).postDataJSON();
  expect(query.herdr).toEqual({ session: "dev", sessionMode: "existing", space: { mode: "existing", id: "wA" }, tab: `New session · ${query.id.slice(0, 8)}` });
});
test("Space reads cannot carry a previous session or machine choice into a new target", async ({ page, request }) => {
  await setup(page, request);
  let release, entered = false;
  await page.route("**/api/machines/*/workspace", async route => {
    const data = route.request().postDataJSON();
    if (data?.operation !== "herdr-workspaces" || data.session !== "slow") return route.continue();
    entered = true; await new Promise(resolve => { release = resolve; });
    await route.fulfill({ json: { operation: "herdr-workspaces", session: "slow", running: true, spaces: [{ id: "w9", name: "Stale space" }] } });
  });
  try {
    await page.locator("#herdr-session").click(); await page.getByRole("option", { name: "slow", exact: true }).click();
    await expect.poll(() => entered).toBe(true);
    await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
    await page.locator("#herdr-session").click(); await page.getByRole("option", { name: "saved · Stopped", exact: true }).click();
    release(); release = undefined;
    await expect(page.locator("#herdr-session")).toHaveText("saved · Stopped");
    await page.locator("#herdr-space").click();
    await expect(page.getByRole("option", { name: "Stale space" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.locator("#new-session-machine").click();
    await page.getByRole("option", { name: "review-node", exact: true }).click();
    await expect(page.locator("#new-session-launcher")).toHaveText("tmux");
    await page.locator("#new-session-launcher").click();
    await page.getByRole("option", { name: "Herdr", exact: true }).click();
    await expect(page.locator("#herdr-session")).toHaveText("Default session");
    await expect(page.locator("#herdr-space")).toHaveText("New Space");
  } finally { release?.(); }
});
test("a removed Space stays unavailable instead of silently choosing another", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#herdr-space").click(); await page.getByRole("option", { name: "Development", exact: true }).click();
  await page.route("**/api/machines/*/workspace", route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "herdr-workspaces") return route.continue();
    return route.fulfill({ json: { operation: query.operation, session: query.session, running: true, spaces: [] } });
  });
  await reopenHerdr(page);
  await expect(page.locator("#herdr-space")).toContainText("Unavailable");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
});
test("old daemon capabilities cannot silently ignore the Herdr target", async ({ page, request }) => {
  await page.route("**/api/machines/*/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "session-capabilities") return route.continue();
    const response = await route.fetch(), data = await response.json(); delete data.herdrSessionSelection;
    await route.fulfill({ json: data });
  });
  const reset = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } }); expect(reset.ok()).toBe(true);
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await openLaunchDialog(page); await page.locator("#new-session-launcher").click();
  await page.getByRole("option", { name: "Herdr", exact: true }).click();
  await expect(page.locator("#new-session-dialog")).toContainText("Update the daemon");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
});

for (const width of [1440, 320]) test(`new Herdr session names are explicit and cannot reuse existing sessions at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 }); await setup(page, request);
  await page.locator("#herdr-session").click();
  await expect(page.getByRole("option", { name: "Default session", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "dev", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "saved · Stopped", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("herdr-session-list.png"), animations: "disabled" });
  await page.getByRole("option", { name: "New session", exact: true }).click();
  await expect(page.locator("#herdr-session-name")).toHaveValue("payments-api");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.locator("#herdr-session-name").fill("saved");
  await expect(page.locator(".herdr-target-fields")).toContainText("already exists");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
  await page.locator("#herdr-space-name").fill("Feature");
  await page.locator("#herdr-session-name").fill("feature-new");
  await reopenHerdr(page);
  await page.locator("#new-session-directory").fill("/workspace/Review");
  await expect(page.locator("#herdr-session-name")).toHaveValue("feature-new");
  await expect(page.locator("#herdr-space-name")).toHaveValue("Feature");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath("herdr-create-named.png"), animations: "disabled" });
  const posted = page.waitForRequest(request => request.postDataJSON()?.operation === "session-open");
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  const query = (await posted).postDataJSON();
  expect(query.herdr).toEqual({ session: "feature-new", sessionMode: "new", space: { mode: "new", name: "Feature" }, tab: `New session · ${query.id.slice(0, 8)}` });
});
test("refresh never silently replaces a removed selected session and default remains selectable", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#herdr-session").click(); await page.getByRole("option", { name: "dev", exact: true }).click();
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON()?.operation !== "herdr-sessions") return route.continue();
    return route.fulfill({ json: { operation: "herdr-sessions", sessions: [{ name: "", running: true }] } });
  });
  await reopenHerdr(page);
  await expect(page.locator("#herdr-session")).toHaveText("Unavailable session");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
  await page.locator("#herdr-session").click();
  await page.getByRole("option", { name: "New session", exact: true }).click();
  await page.locator("#herdr-session-name").fill("other");
  await page.locator("#herdr-session").click(); await page.getByRole("option", { name: "Default session", exact: true }).click();
  await expect(page.locator("#herdr-session-name")).toHaveCount(0);
  await expect(page.locator("#herdr-session")).toHaveText("Default session");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
});
test("session-list errors block creation and offer a retry only on failure", async ({ page, request }) => {
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON()?.operation !== "herdr-sessions") return route.continue();
    return route.fulfill({ status: 502, json: { code: "machine_workspace", error: "Cannot list Herdr sessions" } });
  });
  await setup(page, request);
  await expect(page.locator(".herdr-target-fields")).toContainText("Cannot list Herdr sessions");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
  await page.unroute("**/api/machines/*/workspace");
  await page.locator(".herdr-target-fields").getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await expect(page.locator(".herdr-target-fields [role=alert]")).toHaveCount(0);
});
