import { expect, test } from "@playwright/test";
import { CONTROL_URL, DOCS, expandSessionProjects, INPUT_CAPABILITIES, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const result = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(result.ok()).toBe(true);
  return result.json();
}
const user = { name: "user", description: "Show or switch account", usage: "/user [list | switch <account-id>]" };
function capabilities(accounts, slash) {
  return { read: true, prompt: true, interrupt: true, terminal: false, inspection: accounts ? ["accounts", "quota", "models"] : ["models"],
    input: { ...INPUT_CAPABILITIES, slashCommands: [...INPUT_CAPABILITIES.slashCommands, ...(slash ? [user] : [])] } };
}
async function login(page, request) {
  await control(request, "reset");
  await control(request, "session", { id: PAYMENTS, patch: { capabilities: capabilities(true, true) } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
async function open(page) {
  await page.locator("#session-actions-toggle").click();
  await page.getByRole("menuitem", { name: "Switch user" }).click();
  return page.getByRole("dialog", { name: "Switch user" });
}

for (const width of [1440, 390]) test(`switch user updates only the menu session and its Info at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#message").fill("Keep my draft.");
  const dialog = await open(page);
  await expect(dialog).not.toContainText("Current user:");
  await expect(dialog).not.toContainText("keyring");
  await expect(dialog.getByRole("radio", { name: /fixture-user.*Active/ })).toBeChecked();
  await expect(dialog.getByRole("radio", { name: /restricted-user/ })).toBeDisabled();
  await expect(dialog.locator(".user-switch-option", { hasText: "restricted-user" })).toHaveAttribute("title", /Inference is unavailable/);
  const submit = dialog.getByRole("button", { name: "Switch user", exact: true });
  await expect(submit).toBeDisabled();
  await dialog.getByRole("radio", { name: /work-user/ }).check();
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(dialog).toBeHidden();
  const result = await control(request, "commands");
  expect(result.commands).toHaveLength(1);
  expect(result.commands[0]).toMatchObject({ kind: "slash", text: "/user switch work:2", sessionId: PAYMENTS, generation: "generation-1" });
  expect(result.sessions.find(s => s.id === DOCS).user.login).toBe("fixture-user");
  await expect(page.locator("#message")).toHaveValue("Keep my draft.");
  await page.locator("#session-actions-toggle").click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-session-user")).toHaveText("work-user");
});

test("account reads can be retried and an unconfirmed switch is not resubmitted", async ({ page, request }) => {
  await login(page, request);
  await page.route("**/inspect?*kind=accounts", route => route.fulfill({ json: { snapshot: {} } }));
  const dialog = await open(page);
  await expect(dialog.getByRole("alert")).toContainText("incompatible response");
  await page.unroute("**/inspect?*kind=accounts");
  await dialog.getByRole("button", { name: "Retry" }).click();
  await dialog.getByRole("radio", { name: /work-user/ }).check();
  let submissions = 0;
  await page.route("**/api/commands", route => {
    submissions++;
    return route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  await dialog.getByRole("button", { name: "Switch user", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Nothing was resent.");
  await expect(dialog.getByRole("button", { name: "Switch user", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await open(page);
  await expect(dialog.getByRole("alert")).toContainText("Nothing was resent.");
  await expect(dialog.getByRole("radio", { name: /work-user/ })).toBeDisabled();
  expect(submissions).toBe(1);
});

test("a live account rejection stays in the dialog for the unselected session", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").fill("Payments draft");
  await control(request, "session", { id: DOCS, patch: { title: "Switch target", capabilities: capabilities(true, true) } });
  const card = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  await expect(card).toContainText("Switch target");
  await card.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Switch user" }).click();
  const dialog = page.locator("#user-switch-dialog");
  await dialog.getByRole("radio", { name: /work-user/ }).check();
  await control(request, "inspection", { id: DOCS, snapshot: { kind: "accounts", truncated: false, total: 0, rows: [] } });
  await dialog.getByRole("button", { name: "Switch user", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Account is unavailable.");
  expect((await control(request, "commands")).commands.map(command => command.sessionId)).toEqual([DOCS]);
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await expect(dialog).toContainText("No signed-in accounts.");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.locator("#message")).toHaveValue("Payments draft");
});

test("switch user requires both capabilities and rechecks the menu generation before sending", async ({ page, request }) => {
  await login(page, request);
  const dialog = await open(page);
  await dialog.getByRole("radio", { name: /work-user/ }).check();
  const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  await control(request, "session", { id: PAYMENTS, patch: { generation: "replacement", title: "Replacement" } });
  await expect(card).toContainText("Replacement");
  await dialog.getByRole("button", { name: "Switch user", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("changed");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  for (const [accounts, slash] of [[false, true], [true, false]]) {
    const title = `Capabilities ${accounts} ${slash}`;
    await control(request, "session", { id: DOCS, patch: { title, capabilities: capabilities(accounts, slash) } });
    const other = page.locator(`.session-card[data-session-id="${DOCS}"]`);
    await expect(other).toContainText(title);
    await other.click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Switch user" })).toBeDisabled();
    await page.keyboard.press("Escape");
  }
});

test("extension reload during user switch confirms after reconnect without resending", async ({ page, request }) => {
  await login(page, request);
  const dialog = await open(page);
  await dialog.getByRole("radio", { name: /work-user/ }).check();
  let submissions = 0;
  await page.route("**/api/commands", async route => {
    submissions++;
    const body = route.request().postDataJSON();
    await route.fulfill({
      json: {
        result: {
          commandId: body.id,
          sessionId: body.sessionId,
          generation: body.generation,
          status: "delivery_unknown",
          error: "Extension disconnected before confirming delivery; no automatic retry",
        },
      },
    });
  });
  await dialog.getByRole("button", { name: "Switch user", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("Confirming switch");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await control(request, "session", {
    id: PAYMENTS,
    patch: { generation: "generation-2", connected: true, user: { login: "work-user", host: "github.example" } },
  });
  await expect(dialog).toBeHidden();
  await expect(page.locator("#toast")).toContainText("Switched user: work-user");
  await page.locator("#session-actions-toggle").click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-session-user")).toHaveText("work-user (github.example)");
  expect(submissions).toBe(1);
});
