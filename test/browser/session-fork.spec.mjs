import { test, expect } from "@playwright/test";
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
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep the original draft");
}
async function forkMenu(page, id = PAYMENTS) {
  if (page.viewportSize().width < 600) await page.locator("#sessions-tab").click();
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
  await expect(dialog).toContainText("Documentation build");
  await expect(dialog.locator("#new-session-machine")).toBeDisabled();
  await expect(dialog.locator("#new-session-directory")).toBeDisabled();
  await expect(dialog.locator("#new-session-directory")).toHaveValue("/workspace/docs");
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
  if (width < 600) await page.locator("#sessions-tab").click();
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
  const posted = page.waitForRequest(request => request.method() === "POST" && request.url().includes("/workspace") && request.postDataJSON()?.operation === "session-fork");
  await dialog.getByRole("button", { name: "Fork session", exact: true }).click();
  const query = (await posted).postDataJSON();
  expect(query.launcher).toBe("herdr");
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
  await expect(page.getByRole("button", { name: "Close Fork session", exact: true })).toBeFocused();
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

test("source generation changes reject the captured target without selecting another session", async ({ page, request }) => {
  await setup(page, request);
  await openFork(page, DOCS);
  await expect(page.getByRole("button", { name: "Fork session", exact: true })).toBeEnabled();
  await control(request, "session", { id: DOCS, patch: { generation: "replacement" } });
  await page.getByRole("button", { name: "Fork session", exact: true }).click();
  await expect(page.locator("#new-session-dialog [role=alert]")).toContainText(/changed|Reopen/);
  const inventory = await control(request, "commands");
  expect(inventory.sessions.filter(session => session.machineId === MACHINE && session.title === "Forked Copilot session")).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("#message")).toHaveValue("Keep the original draft");
});
