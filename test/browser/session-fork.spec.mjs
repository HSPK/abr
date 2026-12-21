import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";

async function control(request, operation, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${operation}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function setup(page, request) {
  await control(request, "reset");
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep the original draft");
}
async function forkMenu(page, id = PAYMENTS) {
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${id}"]`).click({ button: "right" });
}
async function openFork(page, id = PAYMENTS) {
  await forkMenu(page, id);
  await page.getByRole("menuitem", { name: "Fork session", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Fork session", exact: true })).toBeVisible();
}

for (const width of [1440, 390, 320]) test(`fork targets the clicked session and preserves the active draft at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  await forkMenu(page, DOCS);
  await page.screenshot({ path: info.outputPath("fork-menu.png"), animations: "disabled" });
  await page.getByRole("menuitem", { name: "Fork session", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Fork session", exact: true });
  await expect(dialog).not.toContainText("Copy saved history");
  await expect(dialog.locator("#new-session-machine")).toBeDisabled();
  await expect(dialog.locator("#new-session-directory")).toBeDisabled();
  await expect(dialog.locator("#new-session-directory")).toHaveValue("/workspace/docs");
  const directoryBox = await dialog.locator("#new-session-directory").boundingBox();
  const tmuxBox = await dialog.locator(".tmux-target-fields .select-control-trigger").boundingBox();
  expect(Math.abs(tmuxBox.x - directoryBox.x)).toBeLessThan(1);
  expect(Math.abs(tmuxBox.width - directoryBox.width)).toBeLessThan(1);
  await expect(dialog.getByRole("button", { name: "Fork session", exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath("fork-dialog.png"), animations: "disabled" });
  const posted = page.waitForRequest(request => request.method() === "POST" && request.url().includes("/workspace") && request.postDataJSON()?.operation === "session-fork");
  const response = page.waitForResponse(response => response.request().postDataJSON()?.operation === "session-fork");
  await dialog.getByRole("button", { name: "Fork session", exact: true }).click();
  const query = (await posted).postDataJSON(), reply = await (await response).json();
  expect(query.source).toEqual({ sessionId: DOCS, generation: "generation-1" });
  expect(query.launcher).toBe("tmux");
  expect(query.cwd).toBeUndefined();
  expect(reply.nativeSessionId).not.toBe(query.id);
  await expect(dialog).toBeHidden();
  await expect(page.locator(".conversation-identity h1")).toHaveText("Forked Copilot session");
  await expect(page.locator("#message")).toHaveValue("");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("Keep the original draft");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("fork honors the saved tmux target and explicit Herdr choice", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    const response = await route.fetch(), data = await response.json();
    data.settings = { revision: 1, tmux: { mode: "shared", socket: "default", session: "work" } };
    return route.fulfill({ json: data });
  });
  await openFork(page);
  const dialog = page.locator("#new-session-dialog");
  await expect(dialog.getByLabel("Target session", { exact: true })).toHaveValue("work");
  await expect(dialog.getByLabel("Socket name", { exact: true })).toHaveValue("default");
  await dialog.locator("#new-session-launcher").click();
  await page.getByRole("option", { name: "Herdr", exact: true }).click();
  await expect(dialog.getByLabel("Tab name", { exact: true })).toHaveCount(0);
  await expect(dialog.locator("#herdr-space-name")).toHaveValue("payments-api");
  const posted = page.waitForRequest(request => request.method() === "POST" && request.url().includes("/workspace") && request.postDataJSON()?.operation === "session-fork");
  await dialog.getByRole("button", { name: "Fork session", exact: true }).click();
  const query = (await posted).postDataJSON();
  expect(query.launcher).toBe("herdr");
  expect(query.herdr.tab).toBe("Payments API · Fork");
  expect(query.tmux).toBeUndefined();
  await expect(page.locator(".conversation-identity h1")).toHaveText("Forked Copilot session");
});

test("old daemon cannot silently create an empty session instead of a fork", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    const response = await route.fetch(), data = await response.json();
    delete data.fork;
    return route.fulfill({ json: data });
  });
  await openFork(page);
  await expect(page.locator("#new-session-dialog")).toContainText("Update the owning daemon");
  await expect(page.getByRole("button", { name: "Fork session", exact: true })).toBeDisabled();
  await expect(page.locator("#new-session-launcher")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Fork session", exact: true })).toBeHidden();
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "New session", exact: true })).toBeVisible();
  await expect(page.locator("#new-session-machine")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
});

test("uncertain fork is not repeated or allowed to consume the active draft", async ({ page, request }) => {
  await setup(page, request);
  let attempts = 0;
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON()?.operation !== "session-fork") return route.continue();
    attempts++;
    return route.fulfill({ status: 504, json: { error: "Fork outcome is unknown" } });
  });
  await openFork(page);
  await page.getByRole("button", { name: "Fork session", exact: true }).click();
  await expect(page.locator("#new-session-dialog [role=alert]")).toContainText("no automatic retry");
  await expect(page.getByRole("button", { name: "Fork session", exact: true })).toBeDisabled();
  await page.locator("#new-session-dialog form").evaluate(form => form.requestSubmit());
  expect(attempts).toBe(1);
  await page.keyboard.press("Escape");
  await expect(page.locator(".conversation-identity h1")).toHaveText("Payments API");
  await expect(page.locator("#message")).toHaveValue("Keep the original draft");
});

for (const width of [1440, 390, 320]) test(`fork rejection uses a compact readable notification without an uncertain-outcome warning at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await setup(page, request);
  await control(request, "events", { type: "user.message", data: {
    content: "<system_notification>\nThe Visual Studio Code connection is available again. IDE tools are working again.\n</system_notification>",
  } });
  const connection = page.locator("#events .automatic-input").filter({ hasText: "VS Code reconnected" });
  await expect(connection).toBeVisible();
  const appearance = notice => notice.locator("summary").evaluate(element => {
    const style = getComputedStyle(element);
    return Object.fromEntries(["fontSize", "fontWeight", "color", "alignItems", "gap", "minHeight"]
      .map(property => [property, style[property]]));
  });
  const reference = await appearance(connection);
  const detail = `This version of abr cannot use the Copilot runtime's native protocol. No fork was requested.\n<aside>Plain text, not markup</aside>\n${"protocol-detail-".repeat(45)}`;
  let attempts = 0;
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON()?.operation !== "session-fork") return route.continue();
    attempts++;
    return route.fulfill({ status: 409, json: { error: detail, code: "machine_workspace" } });
  });
  await openFork(page);
  const dialog = page.locator("#new-session-dialog");
  await dialog.getByRole("button", { name: "Fork session", exact: true }).click();
  const alert = dialog.getByRole("alert"), notice = alert.locator(".compact-notice");
  await expect(notice).toBeVisible();
  await expect(notice.locator("summary")).toHaveText("NotificationFork unavailable");
  expect(await appearance(notice)).toEqual(reference);
  await expect(notice.locator("pre")).toBeHidden();
  await expect(alert).not.toContainText("Check the session list");
  await expect(alert).not.toContainText("no automatic retry");
  await page.screenshot({ path: info.outputPath("fork-rejected-compact.png"), animations: "disabled" });
  await notice.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(notice.locator("pre")).toHaveText(detail);
  await expect(notice.locator("pre")).toBeVisible();
  await expect(notice.locator("aside")).toHaveCount(0);
  expect(await notice.locator("pre").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("fork-rejected-details.png"), animations: "disabled" });
  await expect(dialog.getByRole("button", { name: "Fork session", exact: true })).toBeDisabled();
  await dialog.locator("form").evaluate(form => form.requestSubmit());
  expect(attempts).toBe(1);
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("#message")).toHaveValue("Keep the original draft");
});

test("source generation changes reject the captured target without selecting another session", async ({ page, request }) => {
  await setup(page, request);
  let attempts = 0;
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON()?.operation !== "session-fork") return route.continue();
    attempts++;
    expect(route.request().postDataJSON().source).toEqual({ sessionId: DOCS, generation: "generation-1" });
    await control(request, "session", { id: DOCS, patch: { generation: "replacement" } });
    return route.continue();
  });
  await openFork(page, DOCS);
  await expect(page.getByRole("button", { name: "Fork session", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Fork session", exact: true }).click();
  await expect(page.locator("#new-session-dialog [role=alert]")).toContainText(/changed|Reopen/);
  expect(attempts).toBe(1);
  const inventory = await control(request, "commands");
  expect(inventory.sessions.filter(session => session.machineId === MACHINE && session.title === "Forked Copilot session")).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("#message")).toHaveValue("Keep the original draft");
});
