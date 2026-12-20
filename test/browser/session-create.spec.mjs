import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, MACHINE, OTHER_MACHINE } from "./fixtures.mjs";
import { openMachine, openSidebar } from "./panels.mjs";

async function setup(page, request) {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: {} });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await expect(page.locator("#session-add")).toBeVisible();
}

test("retrying unavailable launch options preserves the directory and never submits", async ({ page, request }, info) => {
  await setup(page, request);
  let reads = 0, starts = 0;
  await page.route("**/api/machines/*/workspace", route => {
    const { operation } = route.request().postDataJSON();
    if (operation === "session-open") starts++;
    if (operation === "session-capabilities" && ++reads === 1)
      return route.fulfill({ status: 404, json: { code: "machine_workspace", error: "File or directory no longer exists" } });
    return route.continue();
  });
  await page.locator("#session-add").click();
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
  await page.locator("#session-add").click();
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
  await page.locator("#session-add").click();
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

  await page.locator("#session-add").click();
  await expect(page.locator("#new-session-launcher")).toHaveText("Herdr");
  await expect(page.locator("#new-session-directory")).toHaveValue("/workspace/services/payments-api");
});

test("searching known projects changes the launch directory only on choice and does not start a session", async ({ page, request }) => {
  await setup(page, request);
  const starts = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().endsWith("/workspace") && r.postDataJSON()?.operation === "session-open") starts.push(r.postDataJSON());
  });
  await page.locator("#session-add").click();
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
  await page.locator("#session-add").click();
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
  } else await page.getByRole("button", { name: "New session", exact: true }).click();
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
  } else await page.getByRole("button", { name: "New session", exact: true }).click();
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
  await page.locator("#session-add").click();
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
  await expect(page.locator("#workspace-copy-feedback")).toHaveText("Workspace path copied");
  expect(Math.abs((await page.locator("#target-pid").boundingBox()).y - before.y)).toBeLessThan(.5);
  await page.locator("#copy-session").click();
  await expect(page.locator("#workspace-copy-feedback")).toBeHidden();
  await expect(page.locator("#session-copy-feedback")).toHaveText("Session ID copied");
});

test("Info read failures require explicit retry and dismissed reads never leak to another session", async ({ page, request }) => {
  await setup(page, request);
  await page.getByRole("button", { name: "New session", exact: true }).click();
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
  await page.getByRole("button", { name: "New session", exact: true }).click();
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
    await page.locator("#session-add").click();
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
  await openSidebar(page);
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

test("unavailable launch methods are not chosen as the initial default", async ({ page, request }) => {
  await setup(page, request);
  await page.route("**/api/machines/*/workspace", route => {
    if (route.request().postDataJSON()?.operation !== "session-capabilities") return route.continue();
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ operation: "session-capabilities", available: true, root: "/fixture",
      background: true, settings: { revision: 0, tmux: { mode: "isolated" } },
      launchers: [{ id: "tmux", available: false }, { id: "herdr", available: true }] }) });
  });
  await page.getByRole("button", { name: "New session", exact: true }).click();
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
  test("shared tmux fields match the other controls and keep their tap areas", async ({ page, request }, info) => {
    await setup(page, request);
    await page.locator("#session-add").tap();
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
      expect(control.height).toBeCloseTo(machine.height, 1);
      expect(Math.round(control.height)).toBeGreaterThanOrEqual(44);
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
  await page.getByRole("button", { name: "New session", exact: true }).click();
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
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await page.locator("#machine-settings .tmux-target-fields .select-control-trigger").click();
  await page.getByRole("option", { name: "Shared tmux session", exact: true }).click();
  await page.getByLabel("Target session", { exact: true }).fill("work");
  await page.getByRole("button", { name: "Save launch settings", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save launch settings", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.locator("#new-session-dialog").getByLabel("Target session", { exact: true })).toHaveValue("work");
  await expect(page.locator("#new-session-dialog").getByLabel("Socket name", { exact: true })).toHaveValue("default");
});

test("saved default launcher survives refresh and a create override does not leak into Fork", async ({ page, request }) => {
  await setup(page, request);
  await page.locator("#machines-tab").click(); await openMachine(page, MACHINE);
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: /^Default launcher / }).click();
  await page.getByRole("option", { name: "Herdr", exact: true }).click();
  await page.getByRole("button", { name: "Save launch settings", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save launch settings", exact: true })).toBeDisabled();
  await page.reload();
  await page.getByRole("button", { name: "New session", exact: true }).click();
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
  await page.getByRole("button", { name: "New session", exact: true }).click();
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
  await page.locator("#session-add").click();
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
