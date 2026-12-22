import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { openSidebar, openLaunchDialog } from "./panels.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, OTHER_MACHINE, OTHER_MACHINE_HOSTNAME, SAVED_SESSION, INPUT_CAPABILITIES } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function setup(page, request, { confirmClose = false } = {}) {
  if (!confirmClose) await page.addInitScript(() => localStorage.setItem("abr.confirm-session-close.v1", "false"));
  await control(request, "reset");
  await control(request, "session", { id: DOCS, patch: { capabilities: {
    read: true, prompt: true, interrupt: true, terminal: false,
    input: { ...INPUT_CAPABILITIES, slashCommands: [...INPUT_CAPABILITIES.slashCommands,
      { name: "exit", description: "Close Copilot and all sessions in its process", usage: "/exit --all-sessions" }] },
  } } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep my conversation draft");
}
async function sidebar(page) {
  await openSidebar(page);
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
}
async function menu(page, id = DOCS) {
  await sidebar(page);
  await page.locator(`.session-card[data-session-id="${id}"]`).click({ button: "right" });
}
const closeAction = page => page.getByRole("menuitem", { name: "Close session", exact: true });
const card = (page, id = DOCS) => page.locator(`.session-card[data-session-id="${id}"]`);
test("close asks by default, remembers only on confirmation and can be re-enabled in Settings", async ({ page, request }) => {
  await setup(page, request, { confirmClose: true });
  const dialog = page.getByRole("dialog", { name: "Close session", exact: true });
  const skip = dialog.getByRole("checkbox", { name: "Don't ask again", exact: true });
  const open = async () => { await menu(page); await closeAction(page).click(); };
  await open();
  await expect(dialog).toHaveAccessibleDescription("Documentation build Closes all sessions in this CLI process.");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await skip.check();
  await page.keyboard.press("Escape");
  await open();
  await expect(skip).not.toBeChecked();
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await skip.check();
  await dialog.getByRole("button", { name: "Close session", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(card(page)).toHaveCount(0);
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  await page.reload();
  await open();
  await expect(card(page)).toHaveCount(0);
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(2);
  await page.locator("#workspace-menu-toggle").click();
  const pref = page.getByRole("switch", { name: "Confirm before closing a session" });
  await expect(pref).not.toBeChecked();
  await pref.check();
  await page.getByRole("button", { name: "Close settings" }).click();
  await page.reload();
  await open();
  await expect(dialog).toBeVisible();
  await control(request, "session", { id: DOCS, patch: { generation: "replacement", title: "Replacement" } });
  await expect(card(page).locator(".card-title")).toHaveText("Replacement");
  await dialog.getByRole("button", { name: "Close session", exact: true }).click();
  await expect(page.locator("#toast")).toContainText("changed");
  expect((await control(request, "commands")).commands).toHaveLength(2);
});
for (const width of [834, 320]) test.describe(`compact close confirmation at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: true, isMobile: true });
  test("a long target wraps without pushing the controls apart", async ({ page, request }, info) => {
    await setup(page, request, { confirmClose: true });
    const title = "Review storage scheduling and delivery receipts across all active sessions";
    await control(request, "session", { id: DOCS, patch: { title } });
    await sidebar(page);
    await expect(card(page).locator(".card-title")).toHaveText(title);
    await menu(page);
    await closeAction(page).click();
    const dialog = page.getByRole("dialog", { name: "Close session", exact: true });
    await expect(dialog.getByText(title, { exact: true })).toBeInViewport({ ratio: 1 });
    const [rect, choice, action] = await dialog.evaluate(el =>
      [el, el.querySelector("label"), el.querySelector("#session-close-cancel")].map(node => node.getBoundingClientRect().toJSON()));
    expect(rect.width).toBeLessThanOrEqual(Math.min(width - 24, 360));
    const label = dialog.locator("label"), cancel = dialog.getByRole("button", { name: "Cancel" });
    await expect(cancel).toHaveCSS("border-radius", "999px");
    await expect(dialog.getByRole("button", { name: "Close session", exact: true })).toHaveCSS("border-radius", "999px");
    expect(choice.x).toBeGreaterThan(rect.x + 10);
    expect(choice.x + choice.width).toBeLessThanOrEqual(action.x);
    expect(Math.abs(choice.y + choice.height / 2 - action.y - action.height / 2)).toBeLessThan(1);
    await page.screenshot({ path: info.outputPath("close-confirmation.png"), animations: "disabled" });
    await label.tap();
    await expect(dialog.getByRole("checkbox")).toBeChecked();
    await cancel.tap();
    await expect(dialog).toBeHidden();
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
});
for (const width of [1440, 390, 320]) {
  test(`close sends native exit to the menu target without changing drafts at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
    await setup(page, request);
    await menu(page);
    await expect.poll(async () => page.getByRole("menu", { name: "Actions", exact: true }).evaluate(menu => {
      const bounds = menu.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight;
    })).toBe(true);
    await page.screenshot({ path: info.outputPath("close-session-menu.png"), animations: "disabled" });
    await closeAction(page).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(card(page)).toHaveCount(0);
    await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
    expect((await control(request, "commands")).commands[0]).toMatchObject({
      sessionId: DOCS, generation: "generation-1", kind: "slash", text: "/exit --all-sessions",
    });
    await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
    await expect(page.locator("#toast")).toBeHidden();
    await menu(page, PAYMENTS);
    await expect(closeAction(page)).toBeDisabled();
  });
}
test("close rejects a stale menu generation and never resends an uncertain exit", async ({ page, request }) => {
  await setup(page, request);
  await menu(page);
  await control(request, "session", { id: DOCS, patch: { generation: "replacement", title: "Replaced session" } });
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"] .card-title`)).toHaveText("Replaced session");
  await closeAction(page).click();
  await expect(page.locator("#toast")).toContainText("changed");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  let submissions = 0;
  await page.route("**/api/commands", route => {
    submissions++;
    return route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  await menu(page);
  await closeAction(page).click();
  await expect(page.locator("#toast")).toContainText("Close unconfirmed; check the session status. Nothing was resent.");
  await menu(page);
  await expect(closeAction(page)).toBeDisabled();
  expect(submissions).toBe(1);
});
for (const status of ["rejected", "delivery_unknown", "accepted"]) test(`close reconciles a later ${status} receipt for an unselected session`, async ({ page, request }) => {
  await setup(page, request);
  let submissions = 0;
  await page.route("**/api/commands", async route => {
    submissions++;
    const response = await route.fetch(), data = await response.json();
    data.result.status = "queued";
    delete data.result.output;
    await route.fulfill({ json: data });
  });
  await page.route("**/api/commands/*", async route => {
    const response = await route.fetch(), data = await response.json();
    data.result.status = status;
    delete data.result.output;
    if (status === "rejected") data.result.error = "No client found for command: exit";
    await route.fulfill({ json: data });
  });
  await menu(page);
  const receipt = page.waitForResponse(r => r.url().includes("/api/commands/") && r.request().method() === "GET");
  await closeAction(page).click();
  await receipt;
  if (status === "accepted") {
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator("#toast")).toBeHidden();
  } else {
    await expect(page.locator("#toast")).toContainText(status === "rejected" ? "No client found for command: exit" : "Close unconfirmed");
    await expect(page.locator("#toast")).toContainText("Documentation build");
    await menu(page);
    if (status === "rejected") await expect(closeAction(page)).toBeEnabled();
    else await expect(closeAction(page)).toBeDisabled();
  }
  await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
  expect(submissions).toBe(1);
});
for (const navigate of [false, true]) test(`close hides the active conversation immediately; rejection preserves drafts (navigate=${navigate})`, async ({ page, request }) => {
  await setup(page, request);
  await card(page).click();
  await page.locator("#message").fill("Docs draft");
  let release, posted = false, submissions = 0;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/commands", async route => {
    submissions++; posted = true;
    await gate;
    await route.fulfill({ status: 409, json: { error: "Target changed" } });
  });
  try {
    await menu(page);
    await closeAction(page).click();
    await expect.poll(() => posted).toBe(true);
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator("#selected-workspace")).toBeHidden();
    await expect(page.locator("#toast")).toBeHidden();
    if (navigate) await card(page, PAYMENTS).click();
    release();
    await expect(page.locator("#toast")).toContainText("Close rejected");
    await expect(card(page)).toBeVisible();
    await expect(page.locator("#message")).toHaveValue(navigate ? "Keep my conversation draft" : "Docs draft");
    expect(submissions).toBe(1);
  } finally { release(); }
});
test("close recovers a lost response from its receipt before the inventory refresh completes", async ({ page, request }) => {
  await setup(page, request);
  let release, submissions = 0;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions", async route => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.route("**/api/commands", async route => {
    submissions++;
    await route.fetch();
    await route.abort("failed");
  });
  await page.route("**/api/commands/*", async route => {
    const response = await route.fetch(), data = await response.json();
    data.result.status = "accepted";
    await route.fulfill({ json: data });
  });
  try {
    await menu(page);
    const receipt = page.waitForResponse(r => r.url().includes("/api/commands/") && r.request().method() === "GET");
    await closeAction(page).click();
    await receipt;
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator("#toast")).toBeHidden();
    await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
    expect(submissions).toBe(1);
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release(); }
});
test("a handled close restores a still-live session after checking inventory, without sending another exit", async ({ page, request }) => {
  await setup(page, request);
  await page.clock.install();
  await page.route("**/api/commands", async route => {
    const response = await route.fetch(), data = await response.json();
    await route.fulfill({ json: { ...data, result: { ...data.result, status: "accepted" } } });
  });
  await menu(page);
  await closeAction(page).click();
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator("#toast")).toBeHidden();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  await page.clock.fastForward(16000);
  await expect(page.locator("#toast")).toContainText("CLI exit is still unconfirmed");
  await menu(page);
  await expect(closeAction(page)).toBeDisabled();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});
test("recent sessions button and shared tmux helper copy are removed", async ({ page, request }) => {
  await setup(page, request);
  await sidebar(page);
  await expect(page.locator("#session-recents")).toHaveCount(0);
  await openLaunchDialog(page);
  const dialog = page.getByRole("dialog", { name: "New session", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /tmux target/i }).click();
  await page.getByRole("option", { name: "Shared tmux session", exact: true }).click();
  await expect(dialog.getByLabel("Target session", { exact: true })).toBeVisible();
  await expect(dialog).not.toContainText("Adds a background window. Creates the target session if it does not exist.");
});
