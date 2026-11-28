import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, OTHER_MACHINE, OTHER_MACHINE_HOSTNAME, SAVED_SESSION, INPUT_CAPABILITIES } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function setup(page, request) {
  await control(request, "reset");
  await control(request, "session", { id: DOCS, patch: { capabilities: {
    read: true, prompt: true, interrupt: true, terminal: false,
    input: { ...INPUT_CAPABILITIES, slashCommands: [...INPUT_CAPABILITIES.slashCommands,
      { name: "exit", description: "Close Copilot and all sessions in its process", usage: "/exit --all-sessions" }] },
  } } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep my conversation draft");
}
async function sidebar(page) {
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
}
async function menu(page, id = DOCS) {
  await sidebar(page);
  await page.locator(`.session-card[data-session-id="${id}"]`).click({ button: "right" });
}
async function recent(page) {
  await sidebar(page);
  await page.getByRole("button", { name: "Recent sessions", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Recent sessions", exact: true })).toBeVisible();
}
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
    await page.getByRole("menuitem", { name: "Close session", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Close session", exact: true });
    await expect(dialog.locator("p")).toHaveText(["Documentation build", "All sessions in the same CLI process will close. Saved history is kept."]);
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    expect((await control(request, "commands")).commands).toHaveLength(0);
    await page.screenshot({ path: info.outputPath("close-session-dialog.png"), animations: "disabled" });
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    expect((await control(request, "commands")).commands).toHaveLength(0);
    await menu(page);
    await page.getByRole("menuitem", { name: "Close session", exact: true }).click();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
    expect((await control(request, "commands")).commands[0]).toMatchObject({
      sessionId: DOCS, generation: "generation-1", kind: "slash", text: "/exit --all-sessions",
    });
    await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
    await menu(page);
    await expect(page.getByRole("menuitem", { name: "Close session", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await menu(page, PAYMENTS);
    await expect(page.getByRole("menuitem", { name: "Close session", exact: true })).toBeDisabled();
  });
  test(`recent native sessions resume with their original ID at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await setup(page, request);
    expect((await control(request, "commands")).sessions.some(session => session.nativeSessionId === SAVED_SESSION)).toBe(false);
    await recent(page);
    const list = page.locator("#recent-sessions-dialog");
    await expect(list.getByRole("button", { name: "Resume Saved native conversation", exact: true })).toBeEnabled();
    await expect(list.getByRole("button", { name: "Resume Running outside abr", exact: true })).toBeDisabled();
    await expect(list.getByLabel("Search saved sessions", { exact: true })).toBeFocused();
    await page.screenshot({ path: info.outputPath("recent-sessions.png"), animations: "disabled" });
    await list.getByLabel("Search saved sessions", { exact: true }).fill("saved native");
    await expect(list.locator(".recent-session-row")).toHaveCount(1);
    await list.getByRole("button", { name: "Resume Saved native conversation", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Resume session", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("#new-session-machine")).toBeDisabled();
    await expect(dialog.locator("#new-session-directory")).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Resume session", exact: true })).toBeEnabled();
    await page.screenshot({ path: info.outputPath("resume-session.png"), animations: "disabled" });
    const posted = page.waitForRequest(request => request.method() === "POST" && request.postDataJSON()?.operation === "session-resume");
    await dialog.getByRole("button", { name: "Resume session", exact: true }).click();
    const command = (await posted).postDataJSON();
    expect(command.source).toEqual({ nativeSessionId: SAVED_SESSION, modifiedAt: "2026-01-02T03:04:05.000Z" });
    expect(command.id).not.toBe(SAVED_SESSION);
    await expect(dialog).toBeHidden();
    await expect(page.locator(".conversation-identity h1")).toHaveText("Saved native conversation");
    expect((await control(request, "commands")).commands).toHaveLength(0);
    await sidebar(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
test("close rejects a stale menu generation and never resends an uncertain exit", async ({ page, request }) => {
  await setup(page, request);
  await menu(page);
  await control(request, "session", { id: DOCS, patch: { generation: "replacement", title: "Replaced session" } });
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"] .card-title`)).toHaveText("Replaced session");
  await page.getByRole("menuitem", { name: "Close session", exact: true }).click();
  await expect(page.locator("#toast")).toContainText("changed");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  let submissions = 0;
  await page.route("**/api/commands", route => {
    submissions++;
    return route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  await menu(page);
  await page.getByRole("menuitem", { name: "Close session", exact: true }).click();
  await page.getByRole("dialog", { name: "Close session", exact: true }).getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#toast")).toContainText("Close unconfirmed; check the session status. Nothing was resent.");
  await menu(page);
  await expect(page.getByRole("menuitem", { name: "Close session", exact: true })).toBeDisabled();
  expect(submissions).toBe(1);
});
for (const status of ["rejected", "delivery_unknown", "accepted"]) test(`close reports a later ${status} receipt for an unselected session`, async ({ page, request }) => {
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
  await page.getByRole("menuitem", { name: "Close session", exact: true }).click();
  await page.getByRole("dialog", { name: "Close session", exact: true }).getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#toast")).toContainText(status === "rejected" ? "No client found for command: exit"
    : status === "accepted" ? "Close requested; CLI exit is not yet confirmed" : "Close unconfirmed");
  await expect(page.locator("#toast")).toContainText("Documentation build");
  await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
  await menu(page);
  if (status === "rejected") await expect(page.getByRole("menuitem", { name: "Close session", exact: true })).toBeEnabled();
  else await expect(page.getByRole("menuitem", { name: "Close session", exact: true })).toBeDisabled();
  expect(submissions).toBe(1);
});
test("close revalidates the target after confirmation opens", async ({ page, request }) => {
  await setup(page, request);
  await menu(page);
  await page.getByRole("menuitem", { name: "Close session", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Close session", exact: true });
  await expect(dialog).toBeVisible();
  await control(request, "session", { id: DOCS, patch: { generation: "replacement", title: "Replaced session" } });
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"] .card-title`)).toHaveText("Replaced session");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#toast")).toContainText("changed");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
});
test("close dismisses confirmation immediately while the receipt is delayed and never repeats", async ({ page, request }) => {
  await setup(page, request);
  let release, posted = false, submissions = 0;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/commands", async route => {
    submissions++; posted = true;
    await gate;
    await route.continue();
  });
  try {
    await menu(page);
    await page.getByRole("menuitem", { name: "Close session", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Close session", exact: true });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => posted).toBe(true);
    await expect(dialog).toBeHidden();
    await expect(page.locator("#toast")).toContainText("Requesting close");
    await expect(page.locator("#toast")).toContainText("Documentation build");
    await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
    await menu(page);
    await expect(page.getByRole("menuitem", { name: "Close session", exact: true })).toBeDisabled();
    expect(submissions).toBe(1);
    release();
    await expect(page.locator("#toast")).toContainText(/Close (?:requested|command handled)/);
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
    await page.getByRole("menuitem", { name: "Close session", exact: true }).click();
    await page.getByRole("dialog", { name: "Close session", exact: true }).getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.locator("#toast")).toContainText("Close requested; CLI exit is not yet confirmed");
    await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
    expect(submissions).toBe(1);
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release(); }
});
test("recent session machine changes discard stale responses", async ({ page, request }) => {
  await setup(page, request);
  let release, blocked = false;
  await page.route(`**/api/machines/${MACHINE}/workspace`, async route => {
    if (route.request().postDataJSON()?.operation !== "session-recents") return route.continue();
    const response = await route.fetch();
    blocked = true;
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  await recent(page);
  await expect.poll(() => blocked).toBe(true);
  await page.locator("#recent-session-machine").click();
  await page.getByRole("option", { name: OTHER_MACHINE_HOSTNAME, exact: true }).click();
  await expect(page.getByRole("button", { name: "Resume Other machine conversation", exact: true })).toBeVisible();
  release();
  await expect(page.getByRole("button", { name: "Resume Saved native conversation", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Resume Other machine conversation", exact: true }).click();
  const posted = page.waitForRequest(request => request.postDataJSON()?.operation === "session-resume");
  await page.getByRole("button", { name: "Resume session", exact: true }).click();
  expect((await posted).url()).toContain(OTHER_MACHINE);
});
test("unknown resume outcomes cannot create an empty session or repeat the launch", async ({ page, request }) => {
  await setup(page, request);
  let attempts = 0;
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON()?.operation !== "session-resume") return route.continue();
    attempts++;
    return route.fulfill({ status: 504, json: { error: "Resume outcome is unknown" } });
  });
  await recent(page);
  await page.getByRole("button", { name: "Resume Saved native conversation", exact: true }).click();
  await page.getByRole("button", { name: "Resume session", exact: true }).click();
  await expect(page.locator("#new-session-dialog [role=alert]")).toContainText("no automatic retry");
  await expect(page.getByRole("button", { name: "Resume session", exact: true })).toBeDisabled();
  await page.locator("#new-session-dialog form").evaluate(form => form.requestSubmit());
  expect(attempts).toBe(1);
  await page.keyboard.press("Escape");
  await expect(page.locator("#message")).toHaveValue("Keep my conversation draft");
});
test("old daemon cannot silently create a new conversation instead of resuming", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    const response = await route.fetch(), data = await response.json();
    delete data.resume;
    return route.fulfill({ json: data });
  });
  await recent(page);
  await page.getByRole("button", { name: "Resume Saved native conversation", exact: true }).click();
  await expect(page.locator("#new-session-dialog")).toContainText("Update the owning daemon");
  await expect(page.getByRole("button", { name: "Resume session", exact: true })).toBeDisabled();
});
