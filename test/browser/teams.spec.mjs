import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, expandSessionProjects } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

async function control(request, action, data = {}) {
  const reply = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(reply.ok()).toBe(true);
  return reply.json();
}
async function login(page, request) {
  await control(request, "reset");
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
async function open(page, id = DOCS, connected = false) {
  await openSidebar(page);
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
  await page.locator(`.session-card[data-session-id="${id}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: connected ? "Disconnect Teams" : "Connect Teams", exact: true }).click();
  await expect(page.locator("#teams-dialog")).toBeVisible();
  await expect(page.locator("#teams-dialog").getByRole("button", { name: connected ? "Disconnect Teams" : "Connect Teams", exact: true })).toBeVisible();
}
for (const width of [1440, 390, 320]) test(`Teams connects the menu target, switches and disconnects without changing drafts at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#message").fill("Keep current draft");
  await open(page);
  const dialog = page.locator("#teams-dialog");
  await expect(dialog.getByRole("button", { name: "Connect Teams", exact: true })).toHaveAttribute("aria-description", "Documentation build");
  await expect(dialog.locator(".teams-target")).toHaveCount(0);
  await expect(dialog).not.toContainText("service's OS user");
  await expect(dialog).not.toContainText("One session at a time");
  await expect(dialog.locator(".teams-steps > li").nth(1).locator("p").first()).toHaveText("Use the same work account as Teams. Server requires CorpNet/VPN.");
  await expect(dialog.locator(".teams-steps > li")).toHaveCount(3);
  await expect(dialog.locator(".teams-steps h3")).toHaveText(["Install the Teams bot", "Sign in on the server", "Connect this session"]);
  await expect(dialog.getByRole("region", { name: "Azure CLI accounts" })).toContainText("fixture-user@example.com");
  await expect(dialog.locator(".teams-account-current")).toHaveText("Current");
  expect(await dialog.evaluate(element => {
    const text = element.querySelector(".teams-status-text").getBoundingClientRect();
    const heading = element.querySelector(".teams-steps h3").getBoundingClientRect();
    return Math.abs(text.left - heading.left);
  })).toBeLessThan(1);
  await expect(dialog).toContainText("az login");
  await expect(dialog.getByRole("link", { name: "Get Teams app package" })).toHaveAttribute("href", /\/bot\.zip$/);
  await page.screenshot({ path: info.outputPath("teams-setup.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "Connect Teams", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Connected");
  await expect(dialog.getByRole("button", { name: "Disconnect Teams", exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath("teams-connected.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#message")).toHaveValue("Keep current draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await open(page, PAYMENTS);
  await expect(dialog.getByRole("status")).toHaveText("Disconnected");
  await expect(dialog.getByRole("status")).toHaveAttribute("data-state", "disconnected");
  await dialog.getByRole("button", { name: "Connect Teams", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Connected");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await open(page, DOCS);
  await expect(dialog.getByRole("status")).toHaveText("Disconnected");
  await expect(dialog.getByRole("button", { name: "Connect Teams", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await open(page, PAYMENTS, true);
  await dialog.getByRole("button", { name: "Disconnect Teams", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Disconnected");
  await expect(page.locator("#message")).toHaveValue("Keep current draft");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("another session's connection error does not appear on the current session", async ({ page, request }) => {
  await login(page, request);
  await control(request, "teams", { error: "Synthetic Docs connection failure" });
  await open(page, DOCS);
  const dialog = page.locator("#teams-dialog");
  await dialog.getByRole("button", { name: "Connect Teams", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Connection needs attention");
  await expect(dialog.getByRole("alert")).toContainText("Synthetic Docs connection failure");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await open(page, PAYMENTS);
  await expect(dialog.getByRole("status")).toHaveText("Disconnected");
  await expect(dialog.getByRole("status")).toHaveAttribute("data-state", "disconnected");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Connect Teams", exact: true })).toBeEnabled();
});
test("Teams setup shows no user or service accounts and refreshes after az login", async ({ page, request }) => {
  await login(page, request);
  await control(request, "teams", { accounts: [] });
  await open(page);
  const accounts = page.getByRole("region", { name: "Azure CLI accounts" });
  await expect(accounts).toContainText("No cached account");
  await expect(page.locator("#teams-dialog").getByRole("button", { name: "Connect Teams", exact: true })).toBeDisabled();
  await control(request, "teams", { accounts: [{ name: "automation", type: "servicePrincipal", current: true }] });
  await page.getByRole("button", { name: "Refresh Azure accounts", exact: true }).click();
  await expect(accounts).toContainText("Service");
  await expect(accounts).toContainText("No selectable user account");
  await control(request, "teams", { accounts: [
    { name: "person@example.com", type: "user", current: false }, { name: "person@example.com", type: "user", current: true },
  ] });
  await page.getByRole("button", { name: "Refresh Azure accounts", exact: true }).click();
  await expect(accounts.locator(".teams-account")).toHaveCount(1);
  await expect(accounts).toContainText("person@example.com");
  await expect(accounts).not.toContainText("No selectable user account");
  expect((await control(request, "commands")).teamsSends).toHaveLength(0);
});

for (const width of [1440, 390, 320]) test(`Teams can connect a non-current account without switching the Azure default at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  const cached = [
    { name: "active@example.com", type: "user", current: true },
    { name: "other@example.com", type: "user", current: false },
  ];
  await control(request, "teams", { accounts: cached });
  await open(page);
  const dialog = page.locator("#teams-dialog"), accounts = dialog.getByRole("region", { name: "Azure CLI accounts" });
  const active = accounts.getByRole("radio", { name: /^active@example.com/ });
  const other = accounts.getByRole("radio", { name: /^other@example.com/ });
  await expect(active).toBeChecked();
  await other.check();
  await other.click();
  await expect(other).toBeChecked();
  await expect(accounts.locator(".teams-account[data-current=true]")).toContainText("active@example.com");
  await dialog.getByRole("button", { name: "Refresh Azure accounts", exact: true }).click();
  await expect(other).toBeChecked();
  await expect(active).not.toBeChecked();
  const alignment = await other.evaluate(element => {
    const radio = element.getBoundingClientRect(), name = element.closest(".teams-account").querySelector(".teams-account-name").getBoundingClientRect();
    return { width: radio.width, height: radio.height, delta: Math.abs(radio.y + radio.height / 2 - name.y - name.height / 2) };
  });
  expect(alignment.width).toBe(14);
  expect(alignment.height).toBe(14);
  expect(alignment.delta).toBeLessThan(2);
  await page.screenshot({ path: info.outputPath("teams-selected-account.png"), animations: "disabled" });
  const posted = page.waitForRequest(item => item.method() === "POST" && new URL(item.url()).pathname === "/api/teams");
  await dialog.getByRole("button", { name: "Connect Teams", exact: true }).click();
  const body = (await posted).postDataJSON();
  expect(body.accountId).toMatch(/^[a-f0-9]{64}$/);
  expect(body).not.toHaveProperty("subscription");
  await expect(dialog.getByRole("status")).toHaveText("Connected");
  expect((await (await page.request.get("/api/teams")).json()).accountId).toBe(body.accountId);
  await expect(other).toBeEnabled();
  await expect(other).toBeChecked();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await open(page, DOCS, true);
  await expect(other).toBeChecked();
  await expect(accounts.locator(".teams-account[data-current=true]")).toContainText("active@example.com");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("refreshing after a selected account disappears never silently selects Current", async ({ page, request }) => {
  await login(page, request);
  await control(request, "teams", { accounts: [
    { name: "active@example.com", type: "user", current: true },
    { name: "removed@example.com", type: "user", current: false },
  ] });
  await open(page);
  const dialog = page.locator("#teams-dialog");
  await dialog.getByRole("radio", { name: /^removed@example.com/ }).check();
  await control(request, "teams", { accounts: [{ name: "active@example.com", type: "user", current: true }] });
  for (let count = 0; count < 2; count++) {
    await dialog.getByRole("button", { name: "Refresh Azure accounts", exact: true }).click();
    await expect(dialog.getByRole("radio", { name: /^active@example.com/ })).not.toBeChecked();
    await expect(dialog.getByRole("button", { name: "Connect Teams", exact: true })).toBeDisabled();
    await expect(dialog).toContainText("Select the account to use");
  }
  expect((await control(request, "commands")).teamsSends).toHaveLength(0);
});

test("same username in different tenants remains individually selectable", async ({ page, request }) => {
  await login(page, request);
  const first = "33333333-3333-4333-8333-333333333333", second = "44444444-4444-4444-8444-444444444444";
  await control(request, "teams", { accounts: [
    { name: "person@example.com", type: "user", current: true, tenant: first },
    { name: "person@example.com", type: "user", current: false, tenant: second },
  ] });
  await open(page);
  const accounts = page.getByRole("region", { name: "Azure CLI accounts" });
  await expect(accounts.locator(".teams-account")).toHaveCount(2);
  await accounts.getByRole("radio", { name: `person@example.com (${second})`, exact: true }).check();
  await expect(accounts.getByRole("radio", { name: `person@example.com (${first})`, exact: true })).not.toBeChecked();
  await expect(accounts).toContainText(`Tenant ${second}`);
});

test("a late account result cannot replace a reopened Teams dialog", async ({ page, request }) => {
  await login(page, request);
  let release, blocked = false;
  await page.route("**/api/teams/accounts", async route => {
    if (blocked) return route.continue();
    const reply = await route.fetch(); blocked = true;
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response: reply });
  });
  try {
    await open(page);
    await expect.poll(() => blocked).toBe(true);
    await page.locator("#teams-close").click();
    await control(request, "teams", { accounts: [{ name: "new-user@example.com", type: "user", current: true }] });
    await open(page, PAYMENTS);
    const accounts = page.getByRole("region", { name: "Azure CLI accounts" });
    await expect(accounts).toContainText("new-user@example.com");
    release();
    await expect(accounts).not.toContainText("fixture-user@example.com");
    await expect(page.locator("#teams-dialog").getByRole("button", { name: "Connect Teams", exact: true })).toHaveAttribute("aria-description", "Payments API");
  } finally { release?.(); }
});

test("failed account inspection is explicit rather than an empty account list", async ({ page, request }) => {
  await login(page, request);
  await page.route("**/api/teams/accounts", route => route.fulfill({ status: 503, json: { error: "unavailable" } }));
  await open(page);
  const accounts = page.getByRole("region", { name: "Azure CLI accounts" });
  await expect(accounts).toContainText("server could not complete");
  await expect(accounts).not.toContainText("No cached account");
});

for (const width of [1440, 320]) test(`Teams connection errors sit below status without a box at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await control(request, "teams", { error: "Teams reply delivery conflict (HTTP 409). Reconnect this session; nothing was automatically retried." });
  await open(page);
  const dialog = page.locator("#teams-dialog");
  await dialog.getByRole("button", { name: "Connect Teams", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Connection needs attention");
  const error = dialog.getByRole("alert");
  await expect(error).toContainText("HTTP 409");
  await expect(error).toHaveCSS("border-top-width", "0px");
  await expect(error).toHaveCSS("border-bottom-width", "0px");
  await expect(error).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const placement = await dialog.evaluate(element => {
    const status = element.querySelector(".teams-status-text").getBoundingClientRect();
    const error = element.querySelector(".teams-connection-error").getBoundingClientRect();
    const steps = element.querySelector(".teams-steps").getBoundingClientRect();
    return { gap: error.top - status.bottom, below: steps.top >= error.bottom, aligned: error.left === status.left };
  });
  expect(placement.gap).toBeGreaterThanOrEqual(0);
  expect(placement.gap).toBeLessThanOrEqual(8);
  expect(placement.below).toBe(true);
  expect(placement.aligned).toBe(true);
  await page.screenshot({ path: info.outputPath("teams-connection-error.png"), animations: "disabled" });
});

test("numbered Teams setup keeps connection controls reachable on a short phone screen", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await login(page, request);
  await control(request, "teams", { accounts: Array.from({ length: 5 }, (_, index) => ({
    name: `account-${index}@example.com`, type: "user", current: index === 0,
  })) });
  await open(page);
  const dialog = page.locator("#teams-dialog");
  await expect(dialog.getByRole("region", { name: "Azure CLI accounts" })).toContainText("account-0@example.com");
  await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeInViewport();
  await expect(dialog.getByRole("button", { name: "Connect Teams", exact: true })).toBeInViewport();
  await expect(dialog.getByRole("button", { name: "Close Connect Teams", exact: true })).toBeInViewport();
  await dialog.locator(".teams-steps").evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(dialog.getByRole("heading", { name: "Connect this session", exact: true })).toBeInViewport();
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("teams-steps-short-phone.png"), animations: "disabled" });
});
test("Teams inbox routes through the real erga command path and sends only the correlated final reply", async ({ page, request }) => {
  await login(page, request);
  await open(page);
  await page.locator("#teams-dialog").getByRole("button", { name: "Connect Teams", exact: true }).click();
  await expect(page.locator("#teams-dialog").getByRole("status")).toHaveText("Connected");
  await page.locator("#teams-close").click();
  await control(request, "teams", { message: { cursor: "001", text: "Describe this session", replyActivityId: "teams-activity" } });
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const command = (await control(request, "commands")).commands[0];
  expect(command).toMatchObject({ sessionId: DOCS, generation: "generation-1", kind: "prompt", mode: "immediate", text: "Describe this session" });
  const renamed = await page.request.put(`/api/sessions/${encodeURIComponent(DOCS)}/annotations`, {
    headers: { origin: new URL(page.url()).origin }, data: { name: "Docs review", tags: [], revision: 0 },
  });
  expect(renamed.ok()).toBe(true);
  expect((await (await page.request.get("/api/teams")).json()).title).toBe("Docs review");
  await control(request, "events", { id: DOCS, type: "user.message", data: { content: command.text, messageId: `native-${command.id}`, turnId: "0" } });
  await control(request, "events", { id: DOCS, type: "assistant.message", data: { phase: "analysis", content: "PRIVATE_REASONING" } });
  await control(request, "events", { id: DOCS, type: "assistant.message", data: { phase: "final_answer", turnId: "3", content: "Public reply from the selected session." } });
  await expect.poll(async () => (await control(request, "commands")).teamsSends.some(item => item.text.includes("Public reply from the selected session."))).toBe(true);
  const sends = (await control(request, "commands")).teamsSends;
  expect(sends.at(-1).activityId).toBe("teams-activity");
  expect(sends.at(-1).text).toBe("Docs review\n\nPublic reply from the selected session.");
  expect(JSON.stringify(sends)).not.toContain("PRIVATE_REASONING");
  await expect.poll(async () => (await (await page.request.get("/api/teams")).json()).busy).toBe(false);
});

test("Teams displays Azure login failures and rejects stale session confirmation", async ({ page, request }) => {
  await login(page, request);
  await control(request, "teams", { error: "Run az login on the erga server." });
  await open(page);
  const dialog = page.locator("#teams-dialog");
  await dialog.getByRole("button", { name: "Connect Teams", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("az login");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await control(request, "teams", { error: "" });
  await expect.poll(async () => (await (await page.request.get("/api/teams")).json()).status).toBe("connected");
  await open(page, PAYMENTS);
  await control(request, "session", { id: PAYMENTS, patch: { generation: "replaced", title: "Replaced session" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .card-title`)).toHaveText("Replaced session");
  await dialog.getByRole("button", { name: "Connect Teams", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("changed");
  const activity = await control(request, "commands");
  expect(activity.commands).toHaveLength(0);
  expect(activity.teamsSends).toHaveLength(1);
});

test("another browser changing the Teams target invalidates an older confirmation", async ({ page, request }) => {
  await login(page, request);
  await open(page);
  const accounts = (await (await page.request.get("/api/teams/accounts")).json()).accounts;
  const selected = accounts.find(account => account.current).id;
  const before = await (await page.request.get(`/api/teams?accountId=${selected}`)).json();
  const reply = await page.request.post("/api/teams", { headers: { origin: new URL(page.url()).origin }, data: { action: "connect", id: crypto.randomUUID(),
    expectedRevision: before.revision, sessionId: PAYMENTS, generation: "generation-1", accountId: selected } });
  expect(reply.ok()).toBe(true);
  const dialog = page.locator("#teams-dialog");
  await expect(dialog.getByRole("alert")).toContainText("connection changed");
  await expect(dialog.getByRole("button", { name: "Connect Teams", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Reload status", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Connect Teams", exact: true })).toBeEnabled();
});

test("closing Teams with the header or Escape restores the menu opener", async ({ page, request }) => {
  await login(page, request);
  await open(page);
  await page.getByRole("button", { name: "Close Connect Teams", exact: true }).click();
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"]`)).toBeFocused();
  const actions = page.locator("#session-actions-toggle");
  await actions.click();
  await page.getByRole("menuitem", { name: "Connect Teams", exact: true }).click();
  await expect(page.locator("#teams-close")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
});

test("a pending Teams change blocks account refresh and keeps newer connected status", async ({ page, request }) => {
  await login(page, request);
  await open(page);
  let release;
  await page.route("**/api/teams", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  const dialog = page.locator("#teams-dialog");
  const refresh = dialog.getByRole("button", { name: "Refresh Azure accounts" });
  try {
    await dialog.getByRole("button", { name: "Connect Teams", exact: true }).click();
    await expect.poll(() => typeof release).toBe("function");
    await expect(dialog.getByRole("status")).toHaveText("Connected");
    await expect(refresh).toBeDisabled();
  } finally { release?.(); }
  await expect(dialog.getByRole("button", { name: "Disconnect Teams", exact: true })).toBeEnabled();
  await refresh.click();
  await expect(dialog.getByRole("button", { name: "Disconnect Teams", exact: true })).toBeEnabled();
  await expect(dialog.getByRole("status")).toHaveText("Connected");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("Teams continues receiving after the browser is closed", async ({ page, request }) => {
  await login(page, request);
  await open(page);
  await page.locator("#teams-dialog").getByRole("button", { name: "Connect Teams", exact: true }).click();
  await expect(page.locator("#teams-dialog").getByRole("status")).toHaveText("Connected");
  await page.close();
  await control(request, "teams", { message: { cursor: "001", text: "After browser close", replyActivityId: "closed-browser" } });
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0]).toMatchObject({ sessionId: DOCS, text: "After browser close" });
});
