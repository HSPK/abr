import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, MACHINE_HOSTNAME } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request) {
  await control(request, "reset");
  await control(request, "teams", { accounts: [
    { name: "active@example.com", type: "user", current: true },
    { name: "other@example.com", type: "user", current: false },
  ] });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
const card = (page, name) => page.getByRole("article", { name: `Teams ${name}`, exact: true });
const item = (page, name) => page.getByRole("button", { name: `Open Teams connection ${name}`, exact: true, includeHidden: true });
const sessionControl = row => row.locator(".select-control-trigger");
async function select(row, id) {
  await sessionControl(row).click();
  await row.page().locator(`.select-control-option[data-value='${JSON.stringify([id, "generation-1"])}']`).click();
}
async function open(page, name) {
  await expect(item(page, name)).toHaveCount(1);
  if (!await item(page, name).isVisible()) await page.getByRole("button", { name: "Browse connections", exact: true }).click();
  await item(page, name).click();
  await expect(card(page, name)).toBeVisible();
  return card(page, name);
}
const status = (page, name) => item(page, name).locator(".session-indicator");

for (const width of [1440, 390, 320]) test(`Connections manages simultaneous accounts and restores the page without touching drafts at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
  await login(page, request);
  await page.locator("#message").fill("Preserve the original draft");
  if (width <= 820) await page.locator("#conversation-nav-toggle").click();
  await page.getByRole("tab", { name: "Connections", exact: true }).click();
  const first = card(page, "active@example.com"), second = card(page, "other@example.com");
  await expect(page.getByRole("heading", { name: "Teams", exact: true })).toBeVisible();
  await expect(item(page, "active@example.com")).toBeVisible();
  await expect(item(page, "other@example.com")).toBeVisible();
  await expect(page.locator("#connection-search")).toHaveValue("");
  await expect(page.locator(".connector-setup")).toHaveCount(0);
  if (width > 820) {
    const panels = await page.locator("#connections-page").evaluate(element => {
      const list = element.querySelector("#connection-list-panel").getBoundingClientRect();
      const detail = element.querySelector("#connection-detail").getBoundingClientRect();
      return { gap: detail.left - list.right, top: detail.top - list.top, height: detail.height - list.height };
    });
    expect(panels.gap).toBe(0);
    await expect(page.locator("#connection-list-panel")).toHaveCSS("border-right-width", "1px");
    await expect(page.locator("#connection-detail")).toHaveCSS("border-width", "0px");
    expect(Math.abs(panels.top)).toBeLessThan(1);
    expect(Math.abs(panels.height)).toBeLessThan(1);
  }
  await open(page, "active@example.com");
  await expect(page.locator(".connection-content")).toHaveCount(1);
  if (width > 820) await expect(page.getByRole("button", { name: "Browse connections", includeHidden: true })).toBeHidden();
  await select(first, DOCS);
  await first.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(first.locator(".connection-state")).toHaveText("Connected");
  await expect(first.locator(".connection-bound-target")).toHaveCount(0);
  await open(page, "other@example.com");
  await select(second, PAYMENTS);
  await second.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(second.locator(".connection-state")).toHaveText("Connected");
  await expect(status(page, "active@example.com")).toHaveAttribute("aria-label", "Connected");
  await expect(second.locator(".connection-metadata")).toContainText(PAYMENTS);
  await expect(sessionControl(second)).toContainText("Payments API");
  await second.getByRole("button", { name: "Check", exact: true }).click();
  await expect(second).toContainText("Teams service reachable");
  const activity = await control(request, "commands");
  expect(activity.commands).toHaveLength(0);
  expect(activity.teamsSends).toHaveLength(2);
  expect(new Set(activity.teamsSends.map(send => send.accountId)).size).toBe(2);
  await open(page, "active@example.com");
  await expect(sessionControl(first)).toContainText("Documentation build");
  await expect(first.locator("dl")).toContainText("generation-1");
  await expect(first.locator("dl")).toContainText(DOCS);
  await page.locator(".connections-content").evaluate(element => { element.scrollTop = 0; });
  await page.screenshot({ path: info.outputPath("connections.png"), fullPage: true, animations: "disabled" });
  if (width <= 820) {
    await page.getByRole("button", { name: "Browse connections", exact: true }).click();
    await expect(item(page, "active@example.com")).toBeFocused();
    await page.screenshot({ path: info.outputPath("connection-list.png"), fullPage: true, animations: "disabled" });
  }
  await page.reload();
  await expect(page.getByRole("tab", { name: "Connections", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(status(page, "active@example.com")).toHaveAttribute("aria-label", "Connected");
  await expect(status(page, "other@example.com")).toHaveAttribute("aria-label", "Connected");
  await open(page, "active@example.com");
  await expect(first.locator(".connection-state")).toHaveText("Connected");
  await open(page, "other@example.com");
  await expect(second.locator(".connection-state")).toHaveText("Connected");
  await select(second, DOCS);
  await expect(second.locator(".connection-bound-target")).toContainText("Payments API");
  await second.getByRole("button", { name: "Switch session", exact: true }).click();
  await expect(second.locator(".connection-metadata")).toContainText(DOCS);
  await expect(second.locator(".connection-bound-target")).toHaveCount(0);
  await expect(second.locator(".connection-state")).toHaveText("Connected");
  await open(page, "active@example.com");
  await first.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(first.locator(".connection-state")).toHaveText("Disconnected");
  await expect(status(page, "other@example.com")).toHaveAttribute("aria-label", "Connected");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const rail = await page.locator("#navigation-rail").evaluate(element => {
    const tabs = [...element.querySelectorAll("[role=tab]")].map(tab => tab.getBoundingClientRect());
    const bounds = element.getBoundingClientRect();
    return { top: tabs.map(tab => tab.top), tabsRight: tabs.at(-1).right,
      systemLeft: element.querySelector(".system-bar").getBoundingClientRect().left,
      right: Math.max(...[...element.querySelectorAll("button")].map(button => button.getBoundingClientRect().right)), edge: bounds.right };
  });
  expect(rail.right).toBeLessThanOrEqual(rail.edge + 1);
  if (width < 600) {
    expect(new Set(rail.top).size).toBe(1);
    expect(rail.tabsRight).toBeLessThanOrEqual(rail.systemLeft);
  }
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  await expect(page.locator("#message")).toHaveValue("Preserve the original draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("compact Connections navigation supports touch and keyboard without overlapping system controls", async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true });
  const page = await context.newPage();
  try {
    await login(page, request);
    await page.getByRole("tab", { name: "Connections", exact: true }).tap();
    await expect(item(page, "active@example.com")).toBeVisible();
    await page.locator("#connection-search").fill("active@");
    await expect(page.locator(".connection-select")).toHaveCount(1);
    await item(page, "active@example.com").tap();
    await expect(page.locator("#connection-detail-heading")).toBeFocused();
    await expect(page.locator("#connection-list-panel")).toBeHidden();
    await page.getByRole("button", { name: "Browse connections", exact: true }).tap();
    await expect(item(page, "active@example.com")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(card(page, "active@example.com")).toBeVisible();
    await page.getByRole("button", { name: "Browse connections", exact: true }).click();
    await page.locator("#connection-search").fill("");
    await expect(page.locator(".connection-select")).toHaveCount(2);
    const gap = await page.locator("#navigation-rail").evaluate(element =>
      element.querySelector(".system-bar").getBoundingClientRect().left - element.querySelector("#connections-tab").getBoundingClientRect().right);
    expect(gap).toBeGreaterThanOrEqual(0);
    await page.locator("#connections-tab").focus();
    await page.keyboard.press("ArrowLeft");
    await expect(page.locator("#machines-tab")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#connections-tab")).toBeFocused();
    await expect(page.locator("#connections-page")).toBeVisible();
  } finally { await context.close(); }
});

test("account-scoped conflicts and failures do not disable another account's controls", async ({ page, request }) => {
  await login(page, request);
  await page.getByRole("tab", { name: "Connections", exact: true }).click();
  const first = card(page, "active@example.com"), second = card(page, "other@example.com");
  const resizer = page.getByRole("separator", { name: "Resize connection list" });
  const previousWidth = Number(await resizer.getAttribute("aria-valuenow"));
  await resizer.focus();
  await page.keyboard.press("ArrowRight");
  await expect(resizer).toHaveAttribute("aria-valuenow", String(previousWidth + 10));
  await open(page, "active@example.com");
  await select(first, DOCS);
  const id = await first.getAttribute("data-account-id");
  const before = await (await page.request.get(`/api/teams?accountId=${id}`)).json();
  const changed = await page.request.post("/api/teams", { headers: { origin: new URL(page.url()).origin },
    data: { action: "connect", id: crypto.randomUUID(), accountId: id, expectedRevision: before.revision, sessionId: PAYMENTS, generation: "generation-1" } });
  expect(changed.ok()).toBe(true);
  await expect(first.getByRole("alert")).toContainText("Connection changed");
  await expect(first.getByRole("button", { name: "Switch session", exact: true })).toBeDisabled();
  await open(page, "other@example.com");
  await expect(second.getByRole("button", { name: "Check", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Reload connections", exact: true }).click();
  await open(page, "active@example.com");
  await expect(sessionControl(first)).toHaveAttribute("data-value", JSON.stringify([DOCS, "generation-1"]));
  await expect(first.getByRole("button", { name: "Switch session", exact: true })).toBeEnabled();
  const secondId = await item(page, "other@example.com").getAttribute("data-account-id");
  await control(request, "teams", { accountId: secondId, error: "Only the second account failed" });
  await open(page, "other@example.com");
  await select(second, DOCS);
  await second.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(second.getByRole("alert")).toContainText("Only the second account failed");
  await open(page, "active@example.com");
  await expect(first.getByRole("alert")).toHaveCount(0);
  await expect(first.locator(".connection-state")).toHaveText("Connected");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("removing an unbound selected account clears its detail without exposing stale controls", async ({ page, request }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await login(page, request);
  await page.getByRole("tab", { name: "Connections", exact: true }).click();
  await open(page, "other@example.com");
  await select(card(page, "other@example.com"), DOCS);
  await control(request, "teams", { accounts: [{ name: "active@example.com", type: "user", current: true }] });
  await page.getByRole("button", { name: "Reload connections", exact: true }).click();
  await expect(item(page, "other@example.com")).toHaveCount(0);
  await expect(page.locator(".connection-content")).toHaveCount(0);
  await expect(page.locator("#connection-detail")).toContainText("Select a connection");
  await expect(item(page, "active@example.com")).toBeVisible();
  expect(errors).toEqual([]);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390]) test(`Teams restores through server restart and refresh without replaying commands at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.getByRole("tab", { name: "Connections", exact: true }).click();
  const row = await open(page, "active@example.com");
  await select(row, DOCS);
  await row.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(row.locator(".connection-state")).toHaveText("Connected");
  const accountId = await row.getAttribute("data-account-id");
  await control(request, "teams", { accountId, message: { cursor: "001", text: "BEFORE_RESTART" } });
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const first = (await control(request, "commands")).commands[0];
  await control(request, "restart-server");
  await control(request, "teams", { accountId, message: { cursor: "002", text: "DURING_DOWNTIME" } });
  await page.reload();
  await expect(page.getByRole("tab", { name: "Connections", exact: true })).toHaveAttribute("aria-selected", "true");
  await open(page, "active@example.com");
  await expect(row.locator(".connection-state")).toHaveText("Connecting…");
  await expect(row.getByRole("alert")).toContainText("Waiting for the original session");
  await expect(row.getByRole("button", { name: "Disconnect", exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath("teams-waiting-for-session.png"), fullPage: true, animations: "disabled" });
  expect((await control(request, "commands")).commands).toHaveLength(1);
  const inventory = (await control(request, "commands")).sessions.filter(session => session.machineId === MACHINE)
    .map(session => ({ ...session, connected: true, generation: "after-server-restart" }));
  await control(request, "machine", { id: MACHINE, hostname: MACHINE_HOSTNAME, connected: true, sessions: inventory });
  await expect(row.locator(".connection-state")).toHaveText(/Connected|Working/);
  await expect(row.locator(".connection-metadata")).toContainText("after-server-restart");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(2);
  const activity = await control(request, "commands");
  expect(activity.commands.map(command => command.text)).toEqual(["BEFORE_RESTART", "DURING_DOWNTIME"]);
  expect(activity.commands[0].id).toBe(first.id);
  expect(activity.commands[1]).toMatchObject({ sessionId: DOCS, generation: "after-server-restart" });
  expect(activity.teamsSends.filter(send => send.text.startsWith("Connected to"))).toHaveLength(1);
  await page.reload();
  await open(page, "active@example.com");
  await expect(row.locator(".connection-state")).toHaveText(/Connected|Working/);
  await control(request, "machine", { id: MACHINE, connected: false });
  await expect(row.getByRole("alert")).toContainText("Waiting for the original session");
  await row.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(row.locator(".connection-state")).toHaveText("Disconnected");
  await control(request, "restart-server");
  await control(request, "machine", { id: MACHINE, hostname: MACHINE_HOSTNAME, connected: true, sessions: inventory });
  await page.reload();
  await open(page, "active@example.com");
  await expect(row.locator(".connection-state")).toHaveText("Disconnected");
  const final = await control(request, "commands");
  expect(final.commands).toHaveLength(2);
  expect(final.teamsSends.filter(send => send.text.startsWith("Connected to"))).toHaveLength(1);
});

test("the shared session select keeps a stale generation explicit instead of retargeting the connection", async ({ page, request }) => {
  await login(page, request);
  await page.getByRole("tab", { name: "Connections", exact: true }).click();
  const row = await open(page, "active@example.com");
  await select(row, DOCS);
  await control(request, "session", { id: DOCS, patch: { generation: "generation-2" } });
  await expect(sessionControl(row)).toHaveText("Selected session unavailable");
  await expect(sessionControl(row)).toHaveAttribute("data-value", JSON.stringify([DOCS, "generation-1"]));
  await expect(row.getByRole("button", { name: "Connect", exact: true })).toBeDisabled();
  await sessionControl(row).click();
  await expect(page.getByRole("option", { name: "Selected session unavailable", exact: true })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("option", { name: "Documentation build · dev-workstation", exact: true }).click();
  await expect(sessionControl(row)).toHaveAttribute("data-value", JSON.stringify([DOCS, "generation-2"]));
  await expect(row.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
  const activity = await control(request, "commands");
  expect(activity.commands).toHaveLength(0);
  expect(activity.teamsSends).toHaveLength(0);
});

for (const width of [1440, 390, 320]) test(`connection settings use the shared select and keep controls together at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await login(page, request);
  if (width <= 820) await page.locator("#conversation-nav-toggle").click();
  await page.getByRole("tab", { name: "Connections", exact: true }).click();
  const row = await open(page, "active@example.com"), trigger = sessionControl(row);
  await expect(row.locator("select")).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-haspopup", "listbox");
  await trigger.click();
  const options = page.getByRole("listbox", { name: "Session for active@example.com", exact: true });
  await expect(options).toBeVisible();
  const menu = await page.locator('.select-control-content[data-popup-owner="connections-page"]').boundingBox();
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(width);
  expect(menu.y).toBeGreaterThanOrEqual(0);
  expect(menu.y + menu.height).toBeLessThanOrEqual(900);
  await page.screenshot({ path: info.outputPath("connection-session-menu-dark.png"), fullPage: true, animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.press("Space");
  await expect(options).toBeVisible();
  await expect(options.getByRole("option", { name: "Select a session", exact: true })).toBeFocused();
  await page.keyboard.press("End");
  await expect(options.getByRole("option", { name: "Payments API · dev-workstation", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("data-value", JSON.stringify([PAYMENTS, "generation-1"]));
  await row.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(row.locator(".connection-state")).toHaveText("Connected");
  const boxes = await row.evaluate(element => {
    const field = element.querySelector(".select-control-trigger").getBoundingClientRect();
    const actions = element.querySelector(".connection-actions").getBoundingClientRect();
    const buttons = [...element.querySelectorAll(".connection-actions > button")].map(button => button.getBoundingClientRect());
    const values = element.querySelector(".connection-metadata dd").getBoundingClientRect();
    return { fieldX: field.x, actionsX: actions.x, valueX: values.x, width: field.width,
      gap: actions.y - field.bottom, top: buttons.map(button => button.top),
      buttonGaps: buttons.slice(1).map((button, index) => button.left - buttons[index].right) };
  });
  expect(Math.abs(boxes.fieldX - boxes.actionsX)).toBeLessThan(1);
  expect(boxes.gap).toBeGreaterThanOrEqual(6);
  expect(boxes.gap).toBeLessThanOrEqual(12);
  expect(new Set(boxes.top).size).toBe(1);
  for (const gap of boxes.buttonGaps) expect(gap).toBeLessThanOrEqual(8);
  if (width > 820) {
    expect(boxes.width).toBeLessThanOrEqual(520);
    expect(Math.abs(boxes.fieldX - boxes.valueX)).toBeLessThan(1);
  }
  await expect(row.locator(".connection-bound-target")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("connection-settings-dark.png"), fullPage: true, animations: "disabled" });
  await trigger.click();
  await page.getByRole("option", { name: "Select a session", exact: true }).click();
  await expect(row.getByRole("button", { name: "Switch session", exact: true })).toBeDisabled();
  await expect(row.locator(".connection-bound-target")).toContainText("Payments API");
  await expect(row.locator(".connection-metadata")).toContainText(PAYMENTS);
  const activity = await control(request, "commands");
  expect(activity.commands).toHaveLength(0);
  expect(activity.teamsSends).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
