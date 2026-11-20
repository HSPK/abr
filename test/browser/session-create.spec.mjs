import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, MACHINE } from "./fixtures.mjs";
import { openMachine } from "./panels.mjs";

async function setup(page, request) {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: {} });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#session-add")).toBeVisible();
}
for (const width of [1440, 390]) test(`session Add creates on the chosen directory without consuming the old draft at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep my existing draft");
  if (width < 600) await page.locator("#sessions-tab").click();
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await expect(page.locator("#new-session-launcher")).toHaveText("tmux");
  await expect(page.locator("#new-session-dialog")).not.toContainText("abr terminal");
  await expect(page.locator("#new-session-dialog")).not.toContainText("daemon-managed terminal");
  await page.locator("#new-session-directory").fill("src");
  await page.screenshot({ path: info.outputPath("new-session.png"), animations: "disabled" });
  const posted = page.waitForRequest(request => request.method() === "POST" && request.url().includes("/workspace") && request.postDataJSON()?.operation === "session-open");
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  const command = (await posted).postDataJSON();
  expect(command.cwd).toBe("src");
  expect(command.launcher).toBe("tmux");
  expect(command.cols).toBeUndefined();
  expect(command.rows).toBeUndefined();
  expect(command.tmux).toEqual({ mode: "isolated" });
  await expect(page.getByRole("dialog", { name: "New session", exact: true })).toBeHidden();
  await expect(page.locator(".conversation-identity h1")).toHaveText("New Copilot session");
  await expect(page.locator("#message")).toHaveValue("");
  if (width < 600) await page.locator("#sessions-tab").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("Keep my existing draft");
});

for (const mode of ["tmux", "Herdr"]) test(`session creation sends the explicit ${mode} choice`, async ({ page, request }, info) => {
  await setup(page, request);
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.locator("#new-session-launcher").click();
  await page.getByRole("option", { name: mode, exact: true }).click();
  await page.screenshot({ path: info.outputPath("launch-method.png"), animations: "disabled" });
  const posted = page.waitForRequest(request => request.method() === "POST" && request.url().includes("/workspace") && request.postDataJSON()?.operation === "session-open");
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  expect((await posted).postDataJSON().launcher).toBe(mode.toLowerCase());
  await expect(page.locator(".conversation-identity h1")).toHaveText("New Copilot session");
});

test("unavailable launchers cannot silently replace the requested launch method", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ operation: "session-capabilities", available: true, root: "/fixture",
      background: true, settings: { revision: 0, tmux: { mode: "isolated" } },
      launchers: [{ id: "tmux", available: false }, { id: "herdr", available: true }] }) });
  });
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
  await expect(page.locator("#new-session-launcher")).toHaveText("tmux · Unavailable");
  await page.locator("#new-session-launcher").click();
  await expect(page.getByRole("option", { name: "tmux · Unavailable", exact: true })).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("option", { name: "Herdr", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  await expect(page.locator("#new-session-launcher")).toHaveText("tmux · Unavailable");
});

for (const width of [1440, 390, 320]) test(`background startup shows attach guidance without a terminal at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  let created;
  await page.route("**/api/machines/*/workspace", route => {
    const query = route.request().postDataJSON();
    if (query?.operation !== "session-open") return route.continue();
    created = query;
    return route.fulfill({ json: { operation: query.operation, id: query.id, cwd: "/fixture", nativeSessionId: query.id,
      launcher: "tmux", attach: "tmux -L shared attach-session -t work:copilot" } });
  });
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.locator("#new-session-dialog .tmux-target-fields .select-control-trigger").click();
  await page.getByRole("option", { name: "Shared tmux session", exact: true }).click();
  await page.getByLabel("Socket name", { exact: true }).fill("shared");
  await page.getByLabel("Target session", { exact: true }).fill("work");
  await page.screenshot({ path: info.outputPath("tmux-target.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await expect(page.locator(".new-session-startup")).toBeVisible();
  expect(created.tmux).toEqual({ mode: "shared", socket: "shared", session: "work" });
  await expect(page.locator("#new-session-dialog iframe, #new-session-dialog .machine-terminal")).toHaveCount(0);
  await expect(page.locator(".session-attach-command")).toContainText("tmux -L shared");
  await page.screenshot({ path: info.outputPath("background-startup.png"), animations: "disabled" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("machine launch defaults persist and are used by new session creation", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#machines-tab").click(); await openMachine(page, MACHINE);
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await page.locator("#machine-settings .tmux-target-fields .select-control-trigger").click();
  await page.getByRole("option", { name: "Shared tmux session", exact: true }).click();
  await page.getByLabel("Target session", { exact: true }).fill("work");
  await page.getByRole("button", { name: "Save launch settings", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save launch settings", exact: true })).toBeDisabled();
  await page.locator("#sessions-tab").click();
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.locator("#new-session-dialog").getByLabel("Target session", { exact: true })).toHaveValue("work");
  await expect(page.locator("#new-session-dialog").getByLabel("Socket name", { exact: true })).toHaveValue("default");
});

test("saved default launcher survives refresh and initializes create, fork and resume without changing explicit choices", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#machines-tab").click(); await openMachine(page, MACHINE);
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: /^Default launcher / }).click();
  await page.getByRole("option", { name: "Herdr", exact: true }).click();
  await page.getByRole("button", { name: "Save launch settings", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save launch settings", exact: true })).toBeDisabled();
  await page.reload();
  await page.locator("#sessions-tab").click();
  for (const kind of ["create", "fork", "resume"]) {
    if (kind === "create") await page.getByRole("button", { name: "New session", exact: true }).click();
    else if (kind === "fork") {
      await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Fork session", exact: true }).click();
    } else {
      await page.getByRole("button", { name: "Recent sessions", exact: true }).click();
      await page.getByRole("button", { name: "Resume Saved native conversation", exact: true }).click();
    }
    await expect(page.locator("#new-session-launcher")).toHaveText("Herdr");
    await page.locator("#new-session-launcher").click();
    await page.getByRole("option", { name: "tmux", exact: true }).click();
    await expect(page.locator("#new-session-launcher")).toHaveText("tmux");
    await page.locator("#new-session-close").click();
  }
});

test("an unavailable saved Herdr default is not silently replaced by tmux", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    const response = await route.fetch(), data = await response.json();
    data.settings.defaultLauncher = "herdr";
    data.launchers.find(launcher => launcher.id === "herdr").available = false;
    return route.fulfill({ json: data });
  });
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.locator("#new-session-launcher")).toHaveText("Herdr · Unavailable");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
});

test("legacy daemon launch settings remain editable without sending a new launcher field", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    const response = await route.fetch(), data = await response.json();
    delete data.settings.defaultLauncher;
    return route.fulfill({ json: data });
  });
  await page.locator("#machines-tab").click(); await openMachine(page, MACHINE);
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Default launcher / })).toBeDisabled();
  await page.locator("#machine-settings .tmux-target-fields .select-control-trigger").click();
  await page.getByRole("option", { name: "Shared tmux session", exact: true }).click();
  const saved = page.waitForRequest(request => request.postDataJSON()?.operation === "session-launch-settings");
  await page.getByRole("button", { name: "Save launch settings", exact: true }).click();
  expect((await saved).postDataJSON().settings.defaultLauncher).toBeUndefined();
});

test("old daemon capabilities cannot enable a foreground terminal fallback", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", route => route.request().postDataJSON()?.operation === "session-capabilities"
    ? route.fulfill({ json: { operation: "session-capabilities", available: false, reason: "Update the owning daemon for background sessions." } }) : route.continue());
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.locator("#new-session-dialog")).toContainText("Update the owning daemon");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
  await expect(page.locator("#new-session-dialog")).not.toContainText("abr terminal");
});

test("navigation tabs preserve pinning and explicit sidebar controls own pin changes", async ({ page, request }) => {
  await setup(page, request);
  await expect(page.locator("#sidebar-toggle")).toHaveCount(0);
  await page.locator("#sessions-tab").click();
  await expect(page.locator(".app-shell")).not.toHaveClass(/sidebar-collapsed/);
  await page.locator("#sessions-tab").click();
  await expect(page.locator(".app-shell")).not.toHaveClass(/sidebar-collapsed/);
  await page.locator("#session-pin").click();
  await expect(page.locator(".app-shell")).toHaveClass(/sidebar-collapsed/);
  await page.locator("#machines-tab").click();
  await expect(page.locator("#machines-page")).toHaveAttribute("data-pinned", "true");
  await page.locator("#machines-tab").click();
  await expect(page.locator("#machines-page")).toHaveAttribute("data-pinned", "true");
  await page.locator("#machine-pin").click();
  await expect(page.locator("#machines-page")).toHaveAttribute("data-pinned", "false");
  await page.locator("#notifications-tab").click();
  await page.locator("#sessions-tab").click();
  await expect(page.locator(".app-shell")).toHaveClass(/sidebar-collapsed/);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.locator("#sessions-tab").click();
  // Include the delayed hover-open window, not just the immediate click result.
  await page.waitForTimeout(250);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.locator("#sessions-tab").press("ArrowRight");
  await expect(page.locator("#boards-tab")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#machine-panel")).toBeHidden();
  await expect(page.locator("#machines-page")).toHaveAttribute("data-pinned", "false");
  await page.locator("#machines-tab").press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.mouse.move(900, 600);
  await page.locator("#sessions-tab").hover();
  await expect(page.locator("#session-pin")).toBeVisible();
  await expect(page.locator("#sessions-tab")).toHaveAttribute("title", "Sessions");
  await page.locator("#session-pin").click();
  await expect(page.locator(".app-shell")).not.toHaveClass(/sidebar-collapsed/);
  await page.locator("#machines-tab").click();
  await expect(page.locator("#machines-page")).toHaveAttribute("data-pinned", "false");
  await expect(page.locator("#machines-tab")).toHaveAttribute("title", "Machines");
  await expect(page.locator("#machine-panel")).toBeHidden();
  await page.mouse.move(900, 600);
  await page.locator("#machines-tab").hover();
  await page.locator("#machine-pin").click();
  await expect(page.locator("#machines-page")).toHaveAttribute("data-pinned", "true");
  await page.locator("#machines-tab").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#boards-tab")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".app-shell")).not.toHaveClass(/sidebar-collapsed/);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#machines-page")).toHaveAttribute("data-pinned", "true");
  await expect(page.locator("#machine-panel").getByRole("button", { name: /Add|New/ })).toHaveCount(0);
});

test("uncertain session creation is not automatically repeated or allowed to consume the current draft", async ({ page, request }) => {
  await setup(page, request);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Still my draft");
  let attempts = 0;
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON()?.operation !== "session-open") return route.continue();
    attempts++;
    return route.fulfill({ status: 504, contentType: "application/json", body: JSON.stringify({ error: "Startup response was lost" }) });
  });
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await expect(page.locator("#new-session-dialog [role=alert]")).toContainText("no automatic retry");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
  await page.locator("#new-session-dialog form").evaluate(form => form.requestSubmit());
  expect(attempts).toBe(1);
  await page.keyboard.press("Escape");
  await expect(page.locator("#message")).toHaveValue("Still my draft");
  await expect(page.locator(".conversation-identity h1")).toHaveText("Payments API");
});
