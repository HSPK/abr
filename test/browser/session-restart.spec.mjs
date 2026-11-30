import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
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
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
  await page.locator(`.session-card[data-session-id="${id}"]`).click({ button: "right" });
}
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
  await page.getByRole("menuitem", { name: "Restart session", exact: true }).click();
  const dialog = page.locator("#restart-dialog");
  await expect(dialog).toContainText("Documentation build");
  await expect(dialog.locator("p")).toHaveText(["Documentation build"]);
  await page.screenshot({ path: info.outputPath("restart-dialog.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await menu(page);
  await page.getByRole("menuitem", { name: "Restart session", exact: true }).click();
  await dialog.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0]).toMatchObject({
    sessionId: DOCS, generation: "generation-1", kind: "slash", text: "/restart",
  });
  await expect(page.locator("#message")).toHaveValue("Keep my active draft");
  await menu(page);
  await expect(page.getByRole("menuitem", { name: "Restart session", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await menu(page, PAYMENTS);
  await expect(page.getByRole("menuitem", { name: "Restart session", exact: true })).toBeDisabled();
});

test("restart rejects a generation changed while confirmation was open", async ({ page, request }) => {
  await login(page, request);
  await menu(page);
  await page.getByRole("menuitem", { name: "Restart session", exact: true }).click();
  await expect(page.locator("#restart-dialog")).toBeVisible();
  await control(request, "session", { id: DOCS, patch: { generation: "replacement", title: "Replaced session" } });
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"] .card-title`)).toHaveText("Replaced session");
  await page.locator("#restart-dialog").getByRole("button", { name: "Restart", exact: true }).click();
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
  await page.getByRole("menuitem", { name: "Restart session", exact: true }).click();
  await page.locator("#restart-dialog").getByRole("button", { name: "Restart", exact: true }).click();
  await expect(page.locator("#toast")).toContainText("Restart unconfirmed; check the session status. Nothing was resent.");
  await expect(page.locator("#action-error")).toBeHidden();
  await expect(page.locator("#command-feedback")).toBeHidden();
  await menu(page);
  await expect(page.getByRole("menuitem", { name: "Restart session", exact: true })).toBeDisabled();
  expect(submissions).toBe(1);
});

test("a late restart receipt cannot close a newer confirmation", async ({ page, request }) => {
  await login(page, request);
  const { sessions } = await control(request, "commands");
  await control(request, "session", { id: PAYMENTS, patch: { capabilities: sessions.find(session => session.id === DOCS).capabilities } });
  let release, blocked = false;
  await page.route("**/api/commands", async route => {
    const response = await route.fetch();
    blocked = true;
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  await menu(page);
  await page.getByRole("menuitem", { name: "Restart session", exact: true }).click();
  await page.locator("#restart-dialog").getByRole("button", { name: "Restart", exact: true }).click();
  await expect.poll(() => blocked).toBe(true);
  try {
    await expect(page.locator("#restart-dialog")).toBeHidden();
    await menu(page, PAYMENTS);
    await page.getByRole("menuitem", { name: "Restart session", exact: true }).click();
    release();
    await expect(page.locator("#toast")).toContainText("Restart command handled");
    await expect(page.locator("#restart-dialog")).toBeVisible();
    await expect(page.locator("#restart-dialog")).toContainText("Payments API");
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release(); }
});
