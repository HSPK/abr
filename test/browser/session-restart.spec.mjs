import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, INPUT_CAPABILITIES } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request) {
  await control(request, "reset");
  await control(request, "session", { id: DOCS, patch: { capabilities: {
    read: true, prompt: true, interrupt: true, terminal: false,
    input: { ...INPUT_CAPABILITIES, slashCommands: [...INPUT_CAPABILITIES.slashCommands,
      { name: "restart", description: "Restart Copilot", usage: "/restart" }] },
  } } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
async function menu(page, id = DOCS) {
  await openSidebar(page);
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
  await page.locator(`.session-card[data-session-id="${id}"]`).click({ button: "right" });
}
const restart = page => page.getByRole("menuitem", { name: "Restart session", exact: true });
const card = (page, id = DOCS) => page.locator(`.session-card[data-session-id="${id}"]`);
for (const width of [1440, 390]) test(`restart targets the menu session, keeps drafts and prevents duplicate requests at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#message").fill("Keep my active draft");
  await menu(page);
  expect(await page.getByRole("menuitem").evaluateAll(items => items.every(item => item.firstElementChild?.tagName.toLowerCase() === "svg"))).toBe(true);
  expect(await page.getByRole("menuitem").evaluateAll(items => items.every(item => {
    const icon = item.firstElementChild, box = icon.getBoundingClientRect();
    return box.width <= 18 && box.height <= 18 && getComputedStyle(icon).fill === "none";
  }))).toBe(true);
  await expect(page.getByRole("menu", { name: "Actions", exact: true })).toBeInViewport();
  await page.screenshot({ path: info.outputPath("session-menu.png"), animations: "disabled" });
  await restart(page).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(card(page).locator(".session-indicator")).toHaveAccessibleName("Restarting");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0]).toMatchObject({
    sessionId: DOCS, generation: "generation-1", kind: "slash", text: "/restart",
  });
  await expect(page.locator("#message")).toHaveValue("Keep my active draft");
  await expect(page.locator("#message")).toBeEditable();
  await expect(page.locator("#toast")).toBeHidden();
  await menu(page);
  await expect(restart(page)).toBeDisabled();
  await page.keyboard.press("Escape");
  await menu(page, PAYMENTS);
  await expect(restart(page)).toBeDisabled();
});

test("restart rejects a generation changed while the menu was open", async ({ page, request }) => {
  await login(page, request);
  await menu(page);
  await control(request, "session", { id: DOCS, patch: { generation: "replacement", title: "Replaced session" } });
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"] .card-title`)).toHaveText("Replaced session");
  await restart(page).click();
  await expect(page.locator("#toast")).toContainText("changed");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("an unconfirmed restart is not resubmitted and does not create a feedback panel", async ({ page, request }) => {
  await login(page, request);
  let submissions = 0;
  await page.route("**/api/commands", route => {
    submissions++;
    return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"unavailable"}' });
  });
  await menu(page);
  const receipt = page.waitForResponse(r => r.url().includes("/api/commands/") && r.request().method() === "GET");
  await restart(page).click();
  await receipt;
  await expect(card(page).locator(".session-indicator")).toHaveAccessibleName("Restarting");
  await expect(page.locator("#toast")).toBeHidden();
  await expect(page.locator("#action-error")).toBeHidden();
  await expect(page.locator("#command-feedback")).toBeHidden();
  await menu(page);
  await expect(restart(page)).toBeDisabled();
  expect(submissions).toBe(1);
});

for (const admitted of [true, false]) test(`a slow restart releases the old session after rechecking inventory, admitted=${admitted}`, async ({ page, request }) => {
  await login(page, request);
  await card(page).click();
  const message = page.locator("#message");
  await message.fill("Keep editing this draft");
  let submissions = 0;
  await page.route("**/api/commands", async route => {
    submissions++;
    if (admitted) await route.continue();
    else await route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  await page.locator("#session-actions-toggle").click();
  await restart(page).click();
  await expect(message).not.toBeEditable();
  await expect(page.locator("#toast")).toContainText(admitted ? "queued the restart" : "Restart is not confirmed", { timeout: 12000 });
  await expect(message).toBeEditable();
  await expect(message).toHaveValue("Keep editing this draft");
  await expect(card(page).locator(".session-indicator")).not.toHaveAccessibleName("Restarting");
  await menu(page);
  await expect(restart(page)).toBeDisabled();
  await page.keyboard.press("Escape");
  await control(request, "session", { id: DOCS, patch: { generation: "restarted-later", connected: true, title: "Reconnected docs" } });
  await expect(card(page).locator(".card-title")).toHaveText("Reconnected docs");
  await menu(page);
  await expect(restart(page)).toBeEnabled();
  expect(submissions).toBe(1);
});

for (const status of ["accepted", "rejected"]) test(`active restart locks immediately and reconciles a later ${status} receipt`, async ({ page, request }) => {
  await login(page, request);
  await card(page).click();
  const message = page.locator("#message"), dot = page.locator(".conversation-status .session-indicator");
  await message.fill("Keep docs draft");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/commands", async route => {
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: { ...data, result: { ...data.result, status: "queued" } } });
  });
  await page.route("**/api/commands/*", async route => {
    const data = await (await route.fetch()).json();
    await held;
    await route.fulfill({ json: { ...data, result: { ...data.result, status, ...(status === "rejected" && { error: "CLI refused restart" }) } } });
  });
  try {
    await page.locator("#session-actions-toggle").click();
    await restart(page).click();
    await expect(page.getByRole("status", { name: "Session status" })).toHaveText("Restarting");
    await expect(dot).toHaveCSS("animation-name", "session-restarting");
    await expect(dot).toHaveCSS("background-color", await page.locator(".conversation-status").evaluate(el => getComputedStyle(el).color));
    await expect(message).not.toBeEditable();
    await message.press("Enter");
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
    await expect(page.locator("#toast")).toBeHidden();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(dot).toHaveCSS("animation-name", "none");
    const receipt = page.waitForResponse(r => r.url().includes("/api/commands/") && r.request().method() === "GET");
    release();
    await receipt;
    if (status === "accepted") {
      await control(request, "session", { id: DOCS, patch: { connected: false, processState: "missing", title: "Reconnecting docs" } });
      await expect(card(page).locator(".card-title")).toHaveText("Reconnecting docs");
      await expect(card(page).locator(".session-indicator")).toHaveAccessibleName("Restarting");
      await expect(message).not.toBeEditable();
      await control(request, "session", { id: DOCS, patch: { connected: true, processState: "present", generation: "restarted" } });
      await expect(page.locator("#toast")).toBeHidden();
    } else await expect(page.locator("#toast")).toContainText("Documentation build: Restart rejected: CLI refused restart");
    await expect(message).toBeEditable();
    await expect(message).toHaveValue("Keep docs draft");
    await expect(card(page).locator(".session-indicator")).not.toHaveAccessibleName("Restarting");
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release(); }
});
