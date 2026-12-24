import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, MACHINE, OTHER_MACHINE } from "./fixtures.mjs";
import { openMachine, openSidebar, openLaunchDialog } from "./panels.mjs";

async function setup(page, request, data = {}) {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await expect(page.locator("#session-add")).toBeVisible();
}

for (const width of [1440, 390]) test(`first message starts exactly one session at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await setup(page, request);
  const starts = [], commands = [];
  page.on("request", r => {
    if (r.method() !== "POST") return;
    if (r.url().endsWith("/workspace") && r.postDataJSON().operation === "session-open") starts.push(r.postDataJSON());
    if (r.url().endsWith("/api/commands")) commands.push(r.postDataJSON());
  });
  const add = page.locator("#session-add"), message = page.locator("#message");
  await expect(add).not.toHaveAttribute("title");
  await add.click();
  await expect(message).toBeFocused();
  await expect(page.locator("#new-session-dialog")).toBeHidden();
  await expect(page.locator("[data-creating-id]")).toHaveCount(0);
  await page.locator("#draft-project").click();
  await page.getByRole("option", { name: "New project" }).click();
  await page.locator("#draft-directory").fill("src");
  await page.getByRole("button", { name: "Use directory" }).click();
  await message.fill("First message");
  await openSidebar(page);
  await add.click();
  await expect(message).toHaveValue("First message");
  await expect(page.locator("#draft-project")).toContainText("src");
  const machine = page.locator("#draft-machine");
  await machine.hover();
  expect(await machine.evaluate(el => {
    const paint = getComputedStyle(el, "::before");
    return [paint.height, paint.borderRadius, getComputedStyle(el).backgroundColor];
  })).toEqual(["28px", "999px", "rgba(0, 0, 0, 0)"]);
  await page.screenshot({ path: info.outputPath("draft.png"), fullPage: true, animations: "disabled" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(starts).toHaveLength(0);
  expect(commands).toHaveLength(0);
  await message.press("Enter");
  await page.locator("#message-form").evaluate(form => form.requestSubmit());
  await expect.poll(() => commands.length).toBe(1);
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ launcher: "tmux", tmux: { mode: "isolated" }, names: { project: "src" } });
  expect(commands[0]).toMatchObject({ kind: "prompt", text: "First message", generation: "created-session",
    sessionId: `${MACHINE}:extension:${starts[0].id}` });
  await expect(message).toHaveValue("");
});

for (const width of [1440, 390]) test.describe(`Native agent at ${width}px`, () => {
  test.use({ viewport: { width, height: 844 }, hasTouch: width === 390 });
  test("only configured agents can receive the first message", async ({ page, request }, info) => {
    await setup(page, request);
    const activate = locator => width === 390 ? locator.tap() : locator.click();
    await activate(page.locator("#session-add"));
    await activate(page.locator("#draft-agent"));
    await expect(page.getByRole("option", { name: /Codex/ })).toContainText("Unavailable");
    await expect(page.getByRole("option", { name: /Codex/ })).toHaveAttribute("data-disabled", "");
    const claude = page.getByRole("option", { name: /Claude Code/ });
    await expect(claude).toContainText("CLI default");
    await page.screenshot({ path: info.outputPath("agent-menu.png"), fullPage: true, animations: "disabled" });
    await activate(claude);
    await expect(page.locator("#draft-agent")).toContainText("Claude Code");
    await expect(page.getByRole("button", { name: "Add images" })).toBeDisabled();
    await expect(page.locator("#draft-launcher")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator("#message").fill("/tmp/example is an ordinary path");
    const started = page.waitForRequest(r => r.url().endsWith("/workspace") && r.postDataJSON().operation === "session-open");
    const sent = page.waitForRequest(r => r.url().endsWith("/api/commands") && r.method() === "POST");
    await activate(page.locator("#send"));
    const query = (await started).postDataJSON();
    expect(query.native).toEqual({ agent: "claude", revision: "0".repeat(64) });
    expect((await sent).postDataJSON()).toMatchObject({ sessionId: `${MACHINE}:claude:${query.id}`,
      generation: "native-session", text: "/tmp/example is an ordinary path", kind: "prompt" });
  });
});

test("Codex uses the saved API default and the exact App Server thread", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#workspace-menu-toggle").click();
  await page.getByRole("navigation", { name: "Settings navigation" }).getByRole("button", { name: "Codex" }).click();
  await page.locator("#agent-access").click();
  await page.getByRole("option", { name: "Custom API" }).click();
  await page.locator("#agent-url").fill("https://example.org/v1");
  await page.getByRole("button", { name: "Test API", exact: true }).click();
  await page.locator("#agent-model").click();
  await page.getByRole("option", { name: "second-model" }).click();
  await page.locator(".agent-form").getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".agent-actions")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.locator("#session-add").click();
  await page.locator("#draft-agent").click();
  const codex = page.getByRole("option", { name: /Codex/ });
  await expect(codex).toContainText("second-model");
  await codex.click();
  await expect(page.locator("#draft-launcher")).toHaveCount(0);
  await expect(page.locator("#composer-model")).toContainText("second-model");
  const opened = page.waitForResponse(r => r.url().endsWith("/workspace") && r.request().postDataJSON().operation === "session-open");
  const sent = page.waitForRequest(r => r.url().endsWith("/api/commands") && r.method() === "POST");
  await page.locator("#message").fill("Start on Codex");
  await page.locator("#send").click();
  const response = await opened, launch = await response.json();
  expect(launch.nativeSessionId).not.toBe(response.request().postDataJSON().id);
  expect((await sent).postDataJSON()).toMatchObject({ sessionId: `${MACHINE}:codex:${launch.nativeSessionId}`,
    generation: "native-session", kind: "prompt", text: "Start on Codex" });
});

test("the standalone launch dialog starts Claude Code without a Copilot prompt", async ({ page, request }) => {
  await setup(page, request);
  await openLaunchDialog(page);
  await page.locator("#new-session-agent").click();
  await page.getByRole("option", { name: /Claude Code/ }).click();
  const started = page.waitForRequest(r => r.url().endsWith("/workspace") && r.postDataJSON().operation === "session-open");
  await page.getByRole("button", { name: "Create session" }).click();
  const query = (await started).postDataJSON();
  expect(query.native.agent).toBe("claude");
  await expect(page.locator("#new-session-dialog")).toBeHidden();
  await expect(page.locator(`.session-card[data-session-id="${MACHINE}:claude:${query.id}"]`)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".conversation-identity h1")).toHaveText("New claude session");
});

test("stale agent settings preserve the draft and require explicit reselection", async ({ page, request }) => {
  await setup(page, request);
  const launches = [], commands = [];
  let revision = "0".repeat(64);
  await page.route("**/api/machines/*/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.checkLaunch && query.agent === "claude") return route.fulfill({ json: { operation: query.operation,
      agent: "claude", revision, access: "account", protocol: "anthropic", baseUrl: "", hasKey: false, signedIn: true,
      launchReady: true, model: launches.length ? "sonnet" : "opus" } });
    if (query.operation !== "session-open") return route.continue();
    launches.push(query.native);
    revision = "1".repeat(64);
    return route.fulfill({ status: 400, json: { code: "machine_workspace", error: "Agent settings changed" } });
  });
  page.on("request", r => { if (r.url().endsWith("/api/commands") && r.method() === "POST") commands.push(r.postDataJSON()); });
  await page.locator("#session-add").click();
  await page.locator("#message").fill("Keep this draft");
  for (const model of ["opus", "sonnet"]) {
    await page.locator("#draft-agent").click();
    await page.getByRole("option", { name: new RegExp(model) }).click();
    await expect(page.locator("#composer-model")).toHaveText(model);
    await page.locator("#send").click();
    await expect(page.locator(".draft-options [role=alert]")).toContainText("Agent settings changed");
    await expect(page.locator("#message")).toHaveValue("Keep this draft");
  }
  expect(launches).toEqual(["0", "1"].map(n => ({ agent: "claude", revision: n.repeat(64) })));
  expect(commands).toEqual([]);
});

test("first message shares the pending capability read instead of starting a second one", async ({ page, request }) => {
  await setup(page, request);
  const held = Promise.withResolvers();
  const operations = [];
  await page.route("**/api/machines/*/workspace", async route => {
    const { operation } = route.request().postDataJSON();
    if (operation === "session-capabilities" || operation === "session-open") operations.push(operation);
    if (operation === "session-capabilities") await held.promise;
    await route.continue();
  });
  try {
    await page.locator("#session-add").click();
    await expect.poll(() => operations).toEqual(["session-capabilities"]);
    await page.locator("#message").fill("Launch now");
    await page.locator("#send").click();
    await expect(page.locator("#message")).not.toBeEditable();
  } finally { held.resolve(); }
  await expect.poll(() => operations).toEqual(["session-capabilities", "session-open"]);
});

test("first message keeps images after rejection and uses the saved Herdr launcher", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#session-add").click();
  await page.locator("#message").fill("Review this image");
  await page.locator("#workspace-menu-toggle").click();
  const saved = page.waitForResponse(r => r.url().endsWith("/workspace") && r.request().postDataJSON().settings?.defaultLauncher === "herdr");
  await page.locator("#settings-launcher").click();
  await page.getByRole("option", { name: "Herdr" }).click();
  expect((await saved).ok()).toBe(true);
  await expect(page.getByRole("listbox", { name: "Default launcher" })).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-page")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Review this image");
  const starts = [];
  await page.route("**/api/machines/*/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "session-open") {
      starts.push(query);
      if (starts.length === 1) return route.fulfill({ status: 400, json: { error: "Launch rejected" } });
    }
    return route.continue();
  });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images" }).click();
  await (await chooser).setFiles({ name: "image.png", mimeType: "image/png",
    buffer: Buffer.from((await page.evaluate(() => document.createElement("canvas").toDataURL())).split(",")[1], "base64") });
  await expect(page.locator("#message-rich img")).toHaveCount(1);
  await page.locator("#send").click();
  await expect(page.locator(".draft-options [role=alert]")).toBeVisible();
  await expect(page.locator("#message-rich img")).toHaveCount(1);
  const posted = page.waitForRequest(r => r.url().endsWith("/api/commands") && r.method() === "POST");
  await page.locator("#send").click();
  const command = (await posted).postDataJSON();
  expect(starts).toHaveLength(2);
  expect(starts[1].herdr).toEqual({ session: "", space: { mode: "new", name: starts[1].names.project },
    tab: `New session · ${starts[1].id.slice(0, 8)}` });
  expect(command.text).toContain("Review this image");
  expect(command.attachments).toHaveLength(1);
});

test("first message restores the local project draft and waits for exact registration", async ({ page, request }) => {
  await setup(page, request);
  const payments = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  await payments.click();
  const message = page.locator("#message");
  await message.fill("Original draft");
  await page.locator("#session-add").click();
  await expect(page.locator("#draft-project")).toContainText("payments-api");
  await message.fill("Only after registration");
  await expect(page.locator(`.project-group:has([data-session-id="${PAYMENTS}"]) .project-sessions [data-draft-id]`)).toHaveText("Draft");
  await payments.click();
  await expect(message).toHaveValue("Original draft");
  await page.locator("[data-draft-id]").click();
  await expect(message).toHaveValue("Only after registration");
  const commands = [];
  page.on("request", r => { if (r.url().endsWith("/api/commands") && r.method() === "POST") commands.push(r.postDataJSON()); });
  await page.route("**/api/machines/*/workspace", route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "session-open") return route.continue();
    return route.fulfill({ json: { operation: query.operation, id: query.id, cwd: query.cwd,
      nativeSessionId: query.id, launcher: "tmux", attach: "tmux attach-session" } });
  });
  const receipt = page.waitForResponse(r => r.url().endsWith("/workspace") && r.request().postDataJSON().operation === "session-open");
  await message.press("Enter");
  const { id, cwd } = await (await receipt).json();
  await expect(message).not.toBeEditable();
  await expect(message).toHaveValue("");
  await expect(page.locator("#events .event.user .event-content")).toHaveText("Only after registration");
  expect(commands).toHaveLength(0);
  const sessionId = `${MACHINE}:extension:${id}`;
  expect((await request.post(`${CONTROL_URL}/session`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { id: PAYMENTS, patch: { id: sessionId, nativeSessionId: id, cwd, generation: "late", activity: "idle" } } })).ok()).toBe(true);
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0]).toMatchObject({ sessionId, generation: "late", text: "Only after registration" });
  await expect(page.getByRole("status", { name: "Starting session" })).toHaveCount(0);
});

test.describe("touch draft", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("destination menus switch without stacking or painting the whole trigger", async ({ page, request }, info) => {
    await setup(page, request);
    await page.locator("#session-add").tap();
    for (const id of ["project", "launcher", "machine", "project"]) {
      const trigger = page.locator(`#draft-${id}`);
      await trigger.tap();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator(".draft-destination [aria-expanded=true]")).toHaveCount(1);
      await expect(page.locator(".select-control-content:visible")).toHaveCount(1);
      if (id === "project") await expect(page.getByRole("combobox", { name: "Find a project" })).not.toBeFocused();
      await expect(trigger).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(page.locator(".select-control-option:visible").first()).toHaveCSS("border-radius", "5px");
    }
    await page.screenshot({ path: info.outputPath("project-touch.png"), fullPage: true, animations: "disabled" });
    await page.getByRole("option", { name: "Home", exact: true }).tap();
    await expect(page.locator(".select-control-content:visible")).toHaveCount(0);
    await page.locator("#draft-project").press("Enter");
    await expect(page.getByRole("combobox", { name: "Find a project" })).toBeFocused();
  });

  test("first message stays editable when the model change is deferred", async ({ page, request }, info) => {
    await setup(page, request);
    await page.locator("#session-add").tap();
    await page.locator("#model-settings").tap();
    await page.locator(".model-option").filter({ hasText: "Fixture model" }).tap();
    await page.getByRole("button", { name: "Use model" }).tap();
    await expect(page.locator("#message")).not.toBeFocused();
    const commands = [];
    await page.route("**/api/commands", async route => {
      const command = route.request().postDataJSON();
      commands.push(command);
      const { id, sessionId, generation } = command;
      await route.fulfill({ json: { result: { commandId: id, sessionId, generation, status: "accepted" } } });
    });
    const message = page.locator("#message");
    await message.fill("Keep this message");
    await page.screenshot({ path: info.outputPath("draft-touch.png"), fullPage: true, animations: "disabled" });
    await page.locator("#send").tap();
    await expect(page.locator(".draft-options")).toHaveCount(0);
    await expect(message).toHaveValue("Keep this message");
    await expect(message).toBeEditable();
    expect(commands.map(c => c.kind)).toEqual(["slash"]);
  });
});

test("first message applies draft model and queue only to the registered session", async ({ page, request }) => {
  await setup(page, request);
  const commands = [], receipts = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().endsWith("/api/commands")) commands.push(r.postDataJSON());
    if (r.method() === "GET" && r.url().includes("/api/commands/")) receipts.push(r.url());
  });
  await page.locator("#session-add").click();
  await page.locator("#input-mode").click();
  await page.locator("#agent-mode-settings").click();
  await expect(page.locator("#mode-popover")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator("#model-settings").click();
  await page.locator(".model-option").filter({ hasText: "Fixture model" }).click();
  await page.getByRole("button", { name: "Use model" }).click();
  await expect(page.locator("#composer-model")).toHaveText("Fixture model");
  expect(commands).toHaveLength(0);
  await page.locator("#message").fill("Use this model");
  await page.locator("#send").click();
  await expect.poll(() => commands.length).toBe(2);
  expect(commands[0]).toMatchObject({ generation: "created-session", kind: "slash", text: "/model gpt-fixture" });
  expect(receipts.some(url => url.endsWith(commands[0].id))).toBe(false);
  expect(commands[1]).toMatchObject({ sessionId: commands[0].sessionId, generation: "created-session",
    kind: "prompt", text: "Use this model", mode: "enqueue" });
});

test("a slow launch setting falls back to the exact receipt without repeating the command", async ({ page, request }) => {
  await setup(page, request, { deferCommands: true });
  const commands = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().endsWith("/api/commands")) commands.push(r.postDataJSON());
  });
  await page.locator("#session-add").click();
  await page.locator("#model-settings").click();
  await page.locator(".model-option").filter({ hasText: "Fixture model" }).click();
  await page.getByRole("button", { name: "Use model" }).click();
  await page.locator("#message").fill("Wait for the setting");
  const queued = page.waitForResponse(r => r.url().endsWith("/api/commands") && r.status() === 202);
  await page.locator("#send").click();
  const { result } = await (await queued).json();
  expect(commands).toMatchObject([{ id: result.commandId, kind: "slash" }]);
  expect((await request.post(`${CONTROL_URL}/command-result`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { commandId: result.commandId, status: "completed" } })).ok()).toBe(true);
  await expect.poll(() => commands).toMatchObject([{ id: result.commandId },
    { kind: "prompt", text: "Wait for the setting", sessionId: result.sessionId, generation: result.generation }]);
});

test("first message remains a draft if model confirmation overlaps a failed sign-out", async ({ page, request }) => {
  await setup(page, request);
  const model = Promise.withResolvers(), logout = Promise.withResolvers();
  const commands = [];
  await page.route("**/api/commands", route => {
    commands.push(route.request().postDataJSON());
    model.resolve(route);
  });
  await page.route("**/api/auth/logout", route => logout.resolve(route));
  await page.locator("#session-add").click();
  await page.locator("#model-settings").click();
  await page.locator(".model-option").filter({ hasText: "Fixture model" }).click();
  await page.getByRole("button", { name: "Use model" }).click();
  await page.locator("#message").fill("Keep until reviewed");
  await page.locator("#send").click();
  const confirmation = await model.promise;
  const { id, sessionId, generation } = commands[0];
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  const pending = await logout.promise;
  await confirmation.fulfill({ json: { result: { commandId: id, sessionId, generation, status: "completed" } } });
  const card = page.locator(`.session-card[data-session-id="${sessionId}"]`);
  await expect(card).toHaveAttribute("data-draft-state", "draft");
  await pending.fulfill({ status: 503, json: { error: "Unavailable" } });
  await expect(page.locator("#disconnect")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-page")).toBeHidden();
  await card.click();
  await expect(page.locator("#message")).toHaveValue("Keep until reviewed");
  expect(commands.map(command => command.kind)).toEqual(["slash"]);
});

test("first message is not retried when the launch is uncertain", async ({ page, request }) => {
  await setup(page, request);
  let launches = 0;
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON().operation !== "session-open") return route.continue();
    launches++;
    return route.fulfill({ status: 504, json: { error: "Startup response was lost" } });
  });
  await page.locator("#session-add").click();
  const message = page.locator("#message");
  await message.fill("Not twice");
  await message.press("Enter");
  await expect(page.locator(".draft-options [role=alert]")).toContainText("Check the session list");
  await message.press("Enter");
  await expect(message).toHaveValue("Not twice");
  await expect(page.locator("#send")).toBeDisabled();
  expect(launches).toBe(1);
});

test("first message waits for the receipt and sends to the new session after navigation", async ({ page, request }) => {
  await setup(page, request);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const commands = [];
  page.on("request", r => { if (r.url().endsWith("/api/commands") && r.method() === "POST") commands.push(r.postDataJSON()); });
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON().operation !== "session-open") return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.locator("#session-add").click();
  await page.locator("#message").fill("Do not redirect");
  await page.locator("#send").click();
  const card = page.locator(".session-card", { hasText: "New Copilot session" });
  await expect(card).toBeVisible();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Different draft");
  expect(commands).toEqual([]);
  const sessionId = await card.getAttribute("data-session-id");
  release();
  await expect.poll(() => commands).toMatchObject([{ sessionId, generation: "created-session", text: "Do not redirect" }]);
  await expect(page.locator("#message")).toHaveValue("Different draft");
  await expect(page.locator("#toast")).not.toContainText("Session started");
  await card.click();
  await expect(page.locator("#message")).toHaveValue("");
  expect(commands).toHaveLength(1);
});

test("session dialogs, dropdowns and context menus share a raised surface across themes", async ({ page, request }) => {
  await setup(page, request);
  const surface = element => {
    const style = getComputedStyle(element);
    return [style.backgroundColor, style.borderTopColor, style.color];
  };
  const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await card.click({ button: "right" });
    const menu = page.locator(".context-menu[data-expanded]");
    const palette = await menu.evaluate(surface);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await openLaunchDialog(page);
    const dialog = page.locator("#new-session-dialog");
    await expect(dialog.locator(".primary")).toBeEnabled();
    expect(await dialog.evaluate(surface)).toEqual(palette);
    expect(palette[0]).not.toBe(await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor));
    await page.locator("#new-session-launcher").click();
    const dropdown = dialog.locator(".select-control-content");
    expect(await dropdown.evaluate(surface)).toEqual(palette);
    await page.keyboard.press("Escape");
    await expect(dropdown).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  }
});

test("retrying unavailable launch options preserves the directory and never submits", async ({ page, request }, info) => {
  await setup(page, request);
  await page.locator("#session-add").click();
  await page.getByRole("button", { name: "New session options" }).click();
  let reads = 0, starts = 0;
  await page.route("**/api/machines/*/workspace", route => {
    const { operation } = route.request().postDataJSON();
    if (operation === "session-open") starts++;
    if (operation === "session-capabilities" && ++reads === 1)
      return route.fulfill({ status: 404, json: { code: "machine_workspace", error: "File or directory no longer exists" } });
    return route.continue();
  });
  await page.getByRole("menuitem", { name: "Start session" }).click();
  const dialog = page.locator("#new-session-dialog"), launcher = dialog.locator("#new-session-launcher");
  const directory = dialog.locator("#new-session-directory"), submit = dialog.getByRole("button", { name: "Create session" });
  await expect(launcher).toHaveText("Unavailable");
  await expect(launcher).toBeDisabled();
  await expect(launcher).toHaveAccessibleDescription(/Launch options not found/);
  await expect(dialog).not.toContainText("File or directory");
  await expect(submit).toBeDisabled();
  await directory.fill("/chosen-project");
  await page.screenshot({ path: info.outputPath("launch-options.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(launcher).toHaveText("tmux");
  await expect(directory).toHaveValue("/chosen-project");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(submit).toBeEnabled();
  expect([reads, starts]).toEqual([2, 0]);
});

test("a missing launch directory can be corrected by choosing a project", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", route => route.request().postDataJSON().operation === "session-open"
    ? route.fulfill({ status: 404, json: { code: "machine_workspace", error: "File or directory no longer exists" } })
    : route.continue());
  await openLaunchDialog(page);
  const directory = page.locator("#new-session-directory");
  await directory.fill("/removed-project");
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await expect(directory).toHaveAccessibleDescription(/Choose another directory/);
  await expect(directory).toHaveValue("/removed-project");
  await page.getByRole("combobox", { name: "Project" }).fill("payments");
  await page.getByRole("option", { name: /^payments-api\b/ }).click();
  await expect(directory).toHaveValue("/workspace/services/payments-api");
  await expect(directory).toHaveAttribute("aria-invalid", "false");
  await expect(page.locator("#new-session-dialog").getByRole("alert")).toHaveCount(0);
});

for (const status of [400, 409, 408, 503]) test(`launch HTTP ${status} distinguishes correction from an uncertain outcome`, async ({ page, request }) => {
  await setup(page, request);
  let submissions = 0;
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON().operation !== "session-open") return route.continue();
    submissions++;
    return route.fulfill({ status, json: { error: "Launch request rejected" } });
  });
  await openLaunchDialog(page);
  const submit = page.getByRole("button", { name: "Create session", exact: true });
  await expect(submit).toBeEnabled();
  await page.locator("#new-session-directory").fill("/chosen-launch-directory");
  await submit.click();
  await expect(page.locator("#new-session-dialog").getByRole("alert")).toBeVisible();
  await expect(page.locator("#new-session-directory")).toHaveValue("/chosen-launch-directory");
  await expect(page.locator(".session-card[data-creating-id]")).toHaveCount(0);
  await expect(page.locator('.project-group[data-project="/chosen-launch-directory"]')).toHaveCount(0);
  if (status === 400) {
    await expect(submit).toBeEnabled();
    await expect(page.locator("#new-session-directory")).toBeEnabled();
    await page.locator("#new-session-directory").fill("/corrected-directory");
    await submit.click();
    await expect.poll(() => submissions).toBe(2);
  } else {
    await expect(submit).toBeDisabled();
    await expect(page.locator("#new-session-directory")).toBeDisabled();
    await expect(page.locator("#new-session-dialog")).toContainText("no automatic retry");
    expect(submissions).toBe(1);
  }
});

test("launch selection uses an available method and retains the selected workspace", async ({ page, request }) => {
  await setup(page, request);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON().operation !== "session-capabilities") return route.continue();
    const response = await route.fetch(), reply = await response.json();
    reply.root = "/different-default-home";
    reply.launchers = reply.launchers.map(item => ({ ...item, available: item.id === "herdr" }));
    return route.fulfill({ response, json: reply });
  });

  await openLaunchDialog(page);
  await expect(page.locator("#new-session-launcher")).toHaveText("Herdr");
  await expect(page.locator("#new-session-directory")).toHaveValue("/workspace/services/payments-api");
});

test("searching known projects changes the launch directory only on choice and does not start a session", async ({ page, request }) => {
  await setup(page, request);
  const starts = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().endsWith("/workspace") && r.postDataJSON()?.operation === "session-open") starts.push(r.postDataJSON());
  });
  await openLaunchDialog(page);
  const project = page.getByRole("combobox", { name: "Project" }), cwd = page.locator("#new-session-directory");
  await expect(project).toBeEnabled();
  const initial = await cwd.inputValue();
  await project.fill("no-such-fixture-project");
  await expect(page.getByText("No matches", { exact: true })).toBeVisible();
  expect(await cwd.inputValue()).toBe(initial);
  await project.fill("services/payments");
  await page.getByRole("option", { name: /^payments-api\b/ }).click();
  await expect(cwd).toHaveValue("/workspace/services/payments-api");
  expect(starts).toHaveLength(0);
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts[0].cwd).toBe("/workspace/services/payments-api");
});

test("dismissed Fork keeps its exit title and immediate New session never inherits its target", async ({ page, request }) => {
  await setup(page, request);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Fork session", exact: true }).click();
  await expect(page.getByRole("button", { name: "Fork session", exact: true })).toBeEnabled();
  const title = await page.evaluate(() => {
    document.getElementById("new-session-close").click();
    return document.querySelector("#new-session-dialog h2")?.textContent;
  });
  expect(title).toBe("Fork session");
  await openLaunchDialog(page);
  await expect(page.getByRole("dialog", { name: "New session", exact: true })).toBeVisible();
  await expect(page.locator("#new-session-machine")).toBeEnabled();
  await expect(page.locator("#new-session-machine")).toBeFocused();
  await expect(page.locator("#new-session-directory")).not.toHaveValue("/workspace/services/payments-api");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
});
for (const kind of ["create", "fork"]) test(`${kind} opens a connected session without startup polling`, async ({ page, request }) => {
  await setup(page, request);
  let submissions = 0;
  await page.route("**/api/machines/*/workspace", async route => {
    if (!["session-open", "session-fork"].includes(route.request().postDataJSON()?.operation)) return route.continue();
    submissions++;
    const response = await route.fetch();
    await expect(page.locator(".session-card .card-title", { hasText: kind === "fork" ? "Forked Copilot session" : "New Copilot session" })).toBeVisible();
    await route.fulfill({ response });
  });
  if (kind === "fork") {
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Fork session", exact: true }).click();
  } else await openLaunchDialog(page);
  const submit = page.getByRole("button", { name: kind === "fork" ? "Fork session" : "Create session", exact: true });
  await expect(submit).toBeEnabled();
  await page.evaluate(() => {
    const original = window.setInterval;
    window.__startupPolls = 0;
    window.setInterval = (callback, timeout, ...args) => {
      if (timeout === 500) { window.__startupPolls++; timeout = 60000; }
      return original(callback, timeout, ...args);
    };
  });
  const receipt = page.waitForResponse(response => response.url().endsWith("/workspace") &&
    response.request().postDataJSON()?.operation === (kind === "fork" ? "session-fork" : "session-open"));
  await submit.click();
  await expect(page.locator("#new-session-dialog")).toBeHidden();
  await expect(page.locator(".conversation-identity h1")).toHaveText(kind === "fork" ? "Forked Copilot session" : "New Copilot session");
  expect((await receipt).ok()).toBe(true);
  expect(await page.evaluate(() => window.__startupPolls)).toBe(0);
  expect(submissions).toBe(1);
});
for (const width of [1440, 390]) for (const kind of ["create", "fork"]) test(`${kind} launch details appear only in Info and survive reload at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  let reply, reads = 0, submissions = 0;
  await page.route("**/api/machines/*/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "session-launch-info") { reads++; return route.continue(); }
    if (!["session-open", "session-fork"].includes(query.operation)) return route.continue();
    submissions++;
    const response = await route.fetch();
    reply = await response.json();
    return route.fulfill({ response });
  });
  if (kind === "fork") {
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Fork session", exact: true }).click();
  } else await openLaunchDialog(page);
  const submit = page.getByRole("button", { name: kind === "fork" ? "Fork session" : "Create session", exact: true });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.locator("#new-session-dialog")).toBeHidden();
  const title = kind === "fork" ? "Forked Copilot session" : "New Copilot session";
  await expect(page.locator(".conversation-identity h1")).toHaveText(title);
  await expect(page.locator(".session-attach-command")).toHaveCount(0);
  expect(reads).toBe(0);
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-launch-method")).toHaveText("tmux");
  await expect(page.locator(".session-attach-command")).toHaveText(reply.attach);
  expect(reads).toBe(1);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async value => { window.__attachCopy = value; } } }));
  await page.getByRole("button", { name: "Copy attach command", exact: true }).click();
  expect(await page.evaluate(() => window.__attachCopy)).toBe(reply.attach);
  await page.screenshot({ path: info.outputPath("session-launch-info.png"), animations: "disabled" });
  await page.locator("#inspector-close").click();
  await page.reload();
  await expect(page.locator("#app")).toBeVisible();
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${MACHINE}:extension:${reply.nativeSessionId}"]`).click();
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator(".session-attach-command")).toHaveText(reply.attach);
  expect(reads).toBe(2);
  expect(submissions).toBe(1);
});

for (const width of [1440, 390]) test(`Info fields stay anchored through loading and Copy feedback at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  await openLaunchDialog(page);
  const submit = page.getByRole("button", { name: "Create session", exact: true });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.locator(".conversation-identity h1")).toHaveText("New Copilot session");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON().operation !== "session-launch-info") return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-launch-method [role=status]")).toBeVisible();
  await expect(page.locator("#inspector-dialog")).toHaveCSS("opacity", "1");
  const before = await page.locator("#target-pid").boundingBox();
  release();
  await expect(page.locator("#inspector-launch-method")).toHaveText("tmux");
  expect(Math.abs((await page.locator("#target-pid").boundingBox()).y - before.y)).toBeLessThan(.5);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } }));
  await page.locator("#copy-workspace").click();
  await expect(page.locator("#workspace-copy-feedback")).toBeHidden();
  expect(Math.abs((await page.locator("#target-pid").boundingBox()).y - before.y)).toBeLessThan(.5);
  await page.locator("#copy-session").click();
  await expect(page.locator("#workspace-copy-feedback")).toBeHidden();
  await expect(page.locator("#session-copy-feedback")).toBeHidden();
});

test("Info read failures require explicit retry and dismissed reads never leak to another session", async ({ page, request }) => {
  await setup(page, request);
  await openLaunchDialog(page);
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await expect(page.locator(".conversation-identity h1")).toHaveText("New Copilot session");
  let reads = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON().operation !== "session-launch-info") return route.continue();
    reads++;
    if (reads === 1) return route.fulfill({ status: 503, json: { error: "Launch details temporarily unavailable" } });
    const response = await route.fetch();
    await held;
    return route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-launch-method [role=alert]")).toBeVisible();
  expect(reads).toBe(1);
  await page.locator("#inspector-launch-method").getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator("#inspector-launch-method [role=status]")).toBeVisible();
  await page.locator("#inspector-close").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  release();
  await expect(page.locator("#inspector-session-title")).toHaveText("Payments API");
  await expect(page.locator("#inspector-launch-method")).toHaveText("Not recorded");
  await expect(page.locator(".session-attach-command")).toHaveCount(0);
  expect(reads).toBe(2);
});
for (const dismiss of [false, true]) test(`late extension registration ${dismiss ? "does not steal focus after dismissal" : "opens immediately after the receipt"}`, async ({ page, request }) => {
  await setup(page, request);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft");
  const project = page.locator(`.project-group[data-machine-id="${MACHINE}"][data-project="/workspace/services/payments-api"]`);
  await project.locator(".project-toggle").click();
  await expect(project.locator(".project-toggle")).toHaveAttribute("aria-expanded", "false");
  let created, submissions = 0;
  await page.route("**/api/machines/*/workspace", route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "session-open") return route.continue();
    created = query; submissions++;
    return route.fulfill({ json: { operation: query.operation, id: query.id, cwd: query.cwd,
      nativeSessionId: query.id, launcher: "tmux", attach: "tmux -L test attach-session" } });
  });
  await openLaunchDialog(page);
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.evaluate(() => {
    const original = window.setInterval;
    window.setInterval = (callback, timeout, ...args) => original(callback, timeout === 500 ? 60000 : timeout, ...args);
  });
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await expect(page.locator("#new-session-dialog")).toBeHidden();
  await expect(page.locator(".conversation-status")).toHaveText("Creating");
  const message = page.locator("#message"), pending = project.locator(".project-sessions .session-card[data-creating-id]");
  await expect(pending).toBeInViewport();
  await expect(pending).toHaveText("New session");
  await message.fill("Draft for the delayed launch");
  await message.press("Enter");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  if (dismiss) await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const response = await request.post(`${CONTROL_URL}/session`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { id: PAYMENTS, patch: { id: `${MACHINE}:extension:${created.id}`, nativeSessionId: created.id,
      generation: "late-launch", title: "Delayed launch", activity: "idle" } } });
  expect(response.ok()).toBe(true);
  await expect(page.locator(".session-card .card-title", { hasText: "Delayed launch" })).toBeVisible();
  await expect(page.locator("#new-session-dialog")).toBeHidden();
  await expect(page.locator(".conversation-identity h1")).toHaveText(dismiss ? "Payments API" : "Delayed launch");
  const registered = project.locator(`.session-card[data-session-id="${MACHINE}:extension:${created.id}"]`);
  await expect(pending).toHaveCount(0);
  await expect(registered.locator(".session-indicator")).toHaveAttribute("data-state", "unread");
  await expect(message).toHaveValue(dismiss ? "Keep this draft" : "Draft for the delayed launch");
  if (!dismiss) await expect(message).toBeFocused();
  await registered.click();
  await expect(registered.locator(".session-indicator")).not.toHaveAttribute("data-state", "unread");
  await expect(message).toHaveValue("Draft for the delayed launch");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  const recorded = await request.post(`${CONTROL_URL}/commands`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect((await recorded.json()).commands).toHaveLength(0);
  const sent = page.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname === "/api/commands");
  await message.press("Enter");
  expect((await sent).postDataJSON()).toMatchObject({ sessionId: `${MACHINE}:extension:${created.id}`,
    generation: "late-launch", text: "Draft for the delayed launch" });
  expect(submissions).toBe(1);
});
test("a relative launch immediately appears in a new project on its chosen machine", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await setup(page, request);
  const cwd = "/workspace/services/payments-api";
  const original = page.locator(`.project-group[data-machine-id="${MACHINE}"][data-project="${cwd}"]`);
  const project = page.locator(`.project-group[data-machine-id="${OTHER_MACHINE}"][data-project="${cwd}"]`);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route(`**/api/machines/${OTHER_MACHINE}/workspace`, async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "session-capabilities") {
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...await response.json(), root: "/workspace" } });
    }
    if (query.operation !== "session-open") return route.continue();
    await held;
    return route.fulfill({ json: { operation: query.operation, id: query.id, cwd, nativeSessionId: query.id,
      launcher: "tmux", attach: "tmux attach-session" } });
  });
  try {
    await openLaunchDialog(page);
    await page.locator("#new-session-machine").click();
    await page.getByRole("option", { name: "review-node", exact: true }).click();
    const directory = page.locator("#new-session-directory");
    await expect(directory).toHaveValue("/workspace");
    await directory.fill("./services/payments-api/");
    await page.getByRole("button", { name: "Create session", exact: true }).click();
    await expect(page.locator("#new-session-dialog")).toBeHidden();
    await openSidebar(page);
    const pending = project.locator("[data-creating-id]");
    await expect(pending).toBeInViewport();
    await expect(original.locator("[data-creating-id]")).toHaveCount(0);
    const id = await pending.getAttribute("data-creating-id");
    release();
    const response = await request.post(`${CONTROL_URL}/session`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
      data: { id: PAYMENTS, patch: { id, machineId: OTHER_MACHINE, nativeSessionId: id.split(":").at(-1), cwd, title: "Registered on review" } } });
    expect(response.ok()).toBe(true);
    await expect(project.locator(`[data-session-id="${id}"]`)).toBeInViewport();
    await expect(pending).toHaveCount(0);
    await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-expanded", "true");
  } finally { release(); }
});
for (const width of [1440, 390]) test(`session Add creates on the chosen directory without consuming the old draft at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep my existing draft");
  await openSidebar(page);
  await openLaunchDialog(page);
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
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("Keep my existing draft");
});

for (const mode of ["tmux", "Herdr"]) test(`session creation sends the explicit ${mode} choice`, async ({ page, request }, info) => {
  await setup(page, request);
  await openLaunchDialog(page);
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.locator("#new-session-launcher").click();
  await page.getByRole("option", { name: mode, exact: true }).click();
  await page.screenshot({ path: info.outputPath("launch-method.png"), animations: "disabled" });
  const posted = page.waitForRequest(request => request.method() === "POST" && request.url().includes("/workspace") && request.postDataJSON()?.operation === "session-open");
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  expect((await posted).postDataJSON().launcher).toBe(mode.toLowerCase());
  await expect(page.locator(".conversation-identity h1")).toHaveText("New Copilot session");
});

test("unavailable launch methods are not chosen as the initial default", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ operation: "session-capabilities", available: true, root: "/fixture",
      background: true, settings: { revision: 0, tmux: { mode: "isolated" } },
      launchers: [{ id: "tmux", available: false }, { id: "herdr", available: true }] }) });
  });
  await openLaunchDialog(page);
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
  await expect(page.locator("#new-session-launcher")).toHaveText("Herdr");
  await page.locator("#new-session-launcher").click();
  await expect(page.getByRole("option", { name: "tmux · Unavailable", exact: true })).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("option", { name: "Herdr", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  await expect(page.locator("#new-session-launcher")).toHaveText("Herdr");
});

test.describe("touch launch form", () => {
  test.use({ viewport: { width: 402, height: 812 }, isMobile: true, hasTouch: true });
  test("shared tmux fields match the other fields above a compact submit action", async ({ page, request }, info) => {
    await setup(page, request);
    await openLaunchDialog(page);
    const dialog = page.locator("#new-session-dialog");
    await dialog.getByRole("button", { name: /tmux target/i }).tap();
    await page.getByRole("option", { name: "Shared tmux session" }).tap();
    await dialog.getByLabel("Socket name").fill("abr");
    await dialog.getByLabel("Target session").fill("abr");
    await dialog.locator("h2").tap();
    await dialog.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
    const layout = await dialog.evaluate(el => {
      const controls = [...el.querySelectorAll(".select-control-trigger, input:not([type=hidden]), button[type=submit]")];
      const bounds = controls.map(control => {
        const { x, y, height, width } = control.getBoundingClientRect();
        const style = getComputedStyle(control);
        const font = parseFloat(style.fontSize) * new DOMMatrix(style.transform).a;
        return { x, y, height, width, font, border: style.borderTopWidth };
      });
      return { bounds, overflow: el.querySelector("form").scrollWidth > el.querySelector("form").clientWidth };
    });
    expect(layout.overflow).toBe(false);
    const [machine, launcher, project, directory, tmux, socket, target, submit] = layout.bounds;
    for (const control of layout.bounds) {
      expect(control.font).toBeCloseTo(machine.font);
      expect(control.height).toBeCloseTo(control === submit ? 34 : 36, 1);
      expect(control.border).toBe("0px");
    }
    expect(socket.y).toBe(target.y);
    expect(project.width).toBeGreaterThan(machine.width);
    expect(socket.x).toBe(machine.x);
    expect(target.x).toBe(launcher.x);
    expect(tmux.y - directory.y).toBeCloseTo(directory.y - project.y);
    expect(socket.y - tmux.y).toBeCloseTo(directory.y - project.y);
    expect(submit.width).toBeCloseTo(tmux.width);
    await page.screenshot({ path: info.outputPath("tmux-touch.png"), animations: "disabled" });
  });
});

for (const width of [1440, 390, 320]) test(`background startup waits quietly before and after the receipt at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  let created, release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/machines/*/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query?.operation !== "session-open") return route.continue();
    created = query;
    await held;
    return route.fulfill({ json: { operation: query.operation, id: query.id, cwd: "/fixture", nativeSessionId: query.id,
      launcher: "tmux", attach: "tmux -L shared attach-session -t work:copilot" } });
  });
  await openLaunchDialog(page);
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.locator("#new-session-dialog .tmux-target-fields .select-control-trigger").click();
  await page.getByRole("option", { name: "Shared tmux session", exact: true }).click();
  await page.getByLabel("Socket name", { exact: true }).fill("shared");
  await page.getByLabel("Target session", { exact: true }).fill("work");
  await page.screenshot({ path: info.outputPath("tmux-target.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await expect(page.locator("#new-session-dialog")).toBeHidden();
  await expect(page.locator(".conversation-identity h1")).toHaveText("New session");
  await expect(page.locator(".conversation-status")).toHaveText("Creating");
  await expect(page.locator(".conversation-status .session-indicator")).toHaveCSS("animation-name", "session-restarting");
  await expect(page.locator("#message")).toBeVisible();
  await expect(page.locator("#message")).toBeEditable();
  await page.locator("#message").fill("Write while starting");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("Write while starting");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  if (width === 1440) await expect(page.locator(".session-card[data-creating-id]")).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: info.outputPath("starting-session.png"), animations: "disabled" });
  release();
  expect(created.tmux).toEqual({ mode: "shared", socket: "shared", session: "work" });
  await expect(page.locator("#new-session-dialog iframe, #new-session-dialog .machine-terminal")).toHaveCount(0);
  await expect(page.locator(".conversation-status")).toHaveText("Creating");
  await expect(page.locator("#selected-workspace")).not.toContainText("tmux -L shared");
  await expect(page.getByRole("button", { name: "Copy attach command" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("background-startup.png"), animations: "disabled" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("machine launch defaults persist and are used by new session creation", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#machines-tab").click(); await openMachine(page, MACHINE);
  await page.getByRole("radio", { name: "Shared tmux session" }).check();
  const saved = page.waitForResponse(response => response.url().endsWith("/workspace") &&
    response.request().postDataJSON()?.settings?.tmux?.session === "work");
  await page.getByLabel("Target session", { exact: true }).fill("work");
  expect((await saved).ok()).toBe(true);
  await openLaunchDialog(page);
  await expect(page.locator("#new-session-dialog").getByLabel("Target session", { exact: true })).toHaveValue("work");
  await expect(page.locator("#new-session-dialog").getByLabel("Socket name", { exact: true })).toHaveValue("default");
});

test("saved default launcher survives refresh and a create override does not leak into Fork", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#machines-tab").click(); await openMachine(page, MACHINE);
  const saved = page.waitForResponse(response => response.url().endsWith("/workspace") &&
    response.request().postDataJSON()?.settings?.defaultLauncher === "herdr");
  await page.getByRole("radio", { name: "Herdr" }).check();
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole("radio", { name: "Herdr" })).toBeChecked();
  await expect(page.locator("#machine-overview .tmux-target-fields")).toHaveCount(0);
  await openLaunchDialog(page);
  const launcher = page.locator("#new-session-launcher");
  await expect(launcher).toHaveText("Herdr");
  await launcher.click();
  await page.getByRole("option", { name: "tmux", exact: true }).click();
  await expect(launcher).toHaveText("tmux");
  await page.locator("#new-session-close").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Fork session", exact: true }).click();
  await expect(launcher).toHaveText("Herdr");
  await expect(page.locator("#new-session-directory")).toHaveValue("/workspace/services/payments-api");
  await expect(page.locator("#new-session-dialog .tmux-target-fields")).toHaveCount(0);
  const posted = page.waitForRequest(r => r.url().endsWith("/workspace") && r.postDataJSON()?.operation === "session-fork");
  await page.getByRole("button", { name: "Fork session", exact: true }).click();
  expect((await posted).postDataJSON()).toMatchObject({ launcher: "herdr", source: { sessionId: PAYMENTS } });
});

test("an unavailable saved default falls back to an available launcher", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    const response = await route.fetch(), data = await response.json();
    data.settings.defaultLauncher = "herdr";
    data.launchers.find(launcher => launcher.id === "herdr").available = false;
    return route.fulfill({ json: data });
  });
  await openLaunchDialog(page);
  await expect(page.locator("#new-session-launcher")).toHaveText("tmux");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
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
  await expect(page.getByRole("radio", { name: "Herdr" })).toBeDisabled();
  const saved = page.waitForRequest(request => request.postDataJSON()?.operation === "session-launch-settings");
  await page.getByRole("radio", { name: "Shared tmux session" }).check();
  expect((await saved).postDataJSON().settings.defaultLauncher).toBeUndefined();
});

test("old daemon capabilities cannot enable a foreground terminal fallback", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", route => route.request().postDataJSON()?.operation === "session-capabilities"
    ? route.fulfill({ json: { operation: "session-capabilities", available: false, reason: "Update the owning daemon for background sessions." } }) : route.continue());
  await openLaunchDialog(page);
  await expect(page.locator("#new-session-dialog")).toContainText("Update the owning daemon");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
  await expect(page.locator("#new-session-dialog")).not.toContainText("abr terminal");
});

test("keyboard group navigation preserves shared pinning and new sessions reopen the session group", async ({ page, request }) => {
  await setup(page, request);
  await expect(page.locator("#sidebar-toggle")).toHaveCount(0);
  await page.locator("#sessions-tab").click();
  await expect(page.locator(".app-shell")).not.toHaveClass(/sidebar-collapsed/);
  await page.locator("#sessions-tab").press("ArrowDown");
  await expect(page.locator("#machines-tab")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#machine-panel")).toBeVisible();
  await expect(page.locator("#machines-page")).toBeHidden();
  await page.locator("#session-pin").click();
  await expect(page.locator(".app-shell")).toHaveClass(/sidebar-collapsed/);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.locator("#sidebar-trigger").press("Enter");
  await expect(page.locator(".app-shell")).not.toHaveClass(/sidebar-collapsed/);
  await expect(page.locator("#machine-panel")).toBeVisible();
  await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-expanded", "false");
  await openLaunchDialog(page);
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#machines-tab")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".conversation-identity h1")).toHaveText("New Copilot session");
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
  await openLaunchDialog(page);
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Create session", exact: true }).click();
  await expect(page.locator("#new-session-dialog [role=alert]")).toContainText("no automatic retry");
  await expect(page.getByRole("button", { name: "Create session", exact: true })).toBeDisabled();
  await page.locator("#new-session-dialog form").evaluate(form => form.requestSubmit());
  expect(attempts).toBe(1);
  await page.keyboard.press("Escape");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("Still my draft");
  await expect(page.locator(".conversation-identity h1")).toHaveText("Payments API");
});
