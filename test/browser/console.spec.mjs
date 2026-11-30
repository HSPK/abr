import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openUserIndex, openWorkspaceControls, refreshWorkspace } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.getByLabel("Server access token", { exact: true }).fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await expandSessionProjects(page);
  await expect(page.locator("#timeline-options")).toHaveCount(0);
}
async function select(page, name = "Payments API") {
  if (await page.locator("#registry-options").isVisible()) await page.keyboard.press("Escape");
  await page.locator(".session-card").filter({ hasText: name }).click();
  await expect(page.locator(".session-card[aria-pressed=true] .card-title")).toHaveText(name);
}
async function openOptions(page, id) {
  if (await page.locator(`#${id}`).isHidden()) await page.locator("#filter-toggle").click();
}

test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const reducedMotion of ["no-preference", "reduce"]) test(`model popovers reverse and clean up without changing draft geometry with ${reducedMotion}`, async ({ page }) => {
  await page.emulateMedia({ reducedMotion });
  await login(page);
  await select(page);
  await page.locator("#message").fill("Keep this draft through repeated toggles");
  const geometry = await page.locator("#message-form").boundingBox();
  await page.locator("#model-settings").click();
  await expect(page.locator("#composer-details")).toBeVisible();
  const reversed = await page.evaluate(async () => {
    const trigger = document.getElementById("model-settings");
    trigger.click();
    const closing = document.getElementById("composer-details");
    const pointer = closing ? getComputedStyle(closing).pointerEvents : "none";
    await new Promise(requestAnimationFrame);
    trigger.click();
    await new Promise(requestAnimationFrame);
    return { pointer, reopened: document.querySelectorAll("#composer-details[data-expanded]").length };
  });

  expect(reversed.pointer).toBe("none");
  expect(reversed.reopened).toBe(1);
  await expect(page.locator("#composer-details")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#composer-details")).toHaveCount(0);
  await expect(page.locator("#model-settings")).toBeFocused();
  await expect(page.locator("#message")).toHaveValue("Keep this draft through repeated toggles");
  expect(await page.locator("#message-form").boundingBox()).toEqual(geometry);
});

test("a departing dialog never takes focus from a newly opened model picker", async ({ page }) => {
  await login(page);
  await select(page);
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-dialog")).toBeVisible();
  await page.evaluate(() => {
    document.getElementById("inspector-close").click();
    document.getElementById("model-settings").click();
  });
  const search = page.getByRole("searchbox", { name: "Search models", exact: true });
  await expect(search).toBeFocused();
  await expect(page.locator("#inspector-dialog")).toHaveCount(0);
  await expect(search).toBeFocused();
});

for (const width of [1440, 320]) {
  test(`live session reordering preserves keyboard focus and the selected draft at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await login(page);
    await select(page);
    await page.locator("#message").fill("Keep the Payments draft and exact target.");
    await page.locator("#input-mode").click();
    if (width <= 820) await page.locator("#sessions-tab").click();
    await page.locator("#session-search").click();
    for (let index = 0; index < 5; index++) await page.keyboard.press("Tab");
    const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
    await expect(docs).toBeFocused();
    const scrollTop = await page.locator(".registry-scroll").evaluate((element) => element.scrollTop);
    await page.screenshot({ path: info.outputPath("keyboard-before-reorder.png") });

    await control(request, "session", { id: DOCS, patch: { activity: "waiting_permission" } });
    await expect(page.locator(".session-card").first()).toHaveAttribute("data-session-id", DOCS);
    await expect(docs).toBeFocused();
    await expect(page.locator(".session-card[aria-pressed=true]")).toHaveAttribute("data-session-id", PAYMENTS);
    await expect(page.locator("#message")).toHaveValue("Keep the Payments draft and exact target.");
    await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
    expect(await page.locator(".registry-scroll").evaluate((element) => element.scrollTop)).toBe(scrollTop);
    await page.screenshot({ path: info.outputPath("keyboard-after-reorder.png") });
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: /Migration review/ })).toBeFocused();

    await page.locator("#session-search").click();
    await control(request, "session", { id: DOCS, patch: { activity: "idle" } });
    await expect(page.locator(".session-card").nth(2)).toHaveAttribute("data-session-id", DOCS);
    await expect(page.locator("#session-search")).toBeFocused();
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
}

test("operator console signs in without storing the bearer token and provides useful session filters", async ({ page }, info) => {
  await page.goto("/");
  await expect(page.locator(".topbar")).toBeHidden();
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.screenshot({ path: info.outputPath("console-access.png"), fullPage: true });
  await page.getByLabel("Server access token", { exact: true }).fill("incorrect-token");
  await page.locator("#connect").click();
  await expect(page.locator("#auth-error")).toBeVisible();
  await expect(page.locator(".topbar")).toBeHidden();
  await page.getByLabel("Server access token", { exact: true }).fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await expandSessionProjects(page);
  await expect(page.locator(".topbar")).toBeVisible();
  await page.screenshot({ path: info.outputPath("console-empty-workspace.png"), fullPage: true });
  await expect(page.locator(".session-card")).toHaveCount(5);
  await expect(page.locator(".overview")).toHaveCount(0);
  await expect(page.locator("#registry-options")).toBeHidden();
  await openOptions(page, "registry-options");
  await expect(page.locator("#filter-attention")).toHaveText("1");
  await page.getByRole("button", { name: /^Attention/ }).click();
  await expect(page.locator(".session-card")).toHaveCount(1);
  await expect(page.locator(".session-card")).toContainText("Migration review");
  await page.getByRole("button", { name: /^All \d/ }).click();
  await page.getByLabel("Search sessions", { exact: true }).fill("payments 4201");
  await expect(page.locator(".session-card")).toHaveCount(1);
  await expect(page.locator(".session-card")).toContainText("Payments API");
  expect(page.url()).not.toContain(TEST_TOKEN);
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(TEST_TOKEN);
  await openWorkspaceControls(page);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator(".topbar")).toBeHidden();
  await expect(page.locator("#token")).toHaveValue("");
});

test("cached session inventory follows live searchable metadata and clears on sign-out", async ({ page, request }, info) => {
  await login(page);
  await select(page);
  await page.locator("#message").fill("Keep the selected Payments draft.");
  await page.locator("#session-search").fill("fresh 9876");
  await expect(page.locator("#no-sessions")).toBeVisible();
  await control(request, "session", { id: PAYMENTS, patch: {
    title: "Fresh registry title", cwd: "/workspace/updated", pid: 9876,
  } });
  await expect(page.locator(".session-card")).toHaveCount(1);
  await expect(page.locator(".session-card .card-title")).toHaveText("Fresh registry title");
  await expect(page.locator(".session-card[aria-pressed=true]")).toHaveAttribute("data-session-id", PAYMENTS);
  await expect(page.locator("#message")).toHaveValue("Keep the selected Payments draft.");
  await expect(page.locator("#session-search")).toBeFocused();

  await openOptions(page, "registry-options");
  await page.locator('[data-status="attention"]').click();
  await expect(page.locator("#no-sessions")).toBeVisible();
  await control(request, "session", { id: PAYMENTS, patch: { activity: "waiting_input" } });
  await expect(page.locator(".session-card")).toHaveCount(1);
  await expect(page.locator("#filter-attention")).toHaveText("2");
  await page.screenshot({ path: info.outputPath("live-inventory-filter.png") });
  await page.keyboard.press("Escape");
  await control(request, "session", { id: PAYMENTS, patch: { title: "Replacement title", pid: 4321 } });
  await expect(page.locator("#no-sessions")).toBeVisible();
  await page.locator("#clear-filters").click();
  await page.locator("#session-search").fill("replacement updated 4321");
  await expect(page.locator(".session-card")).toHaveCount(1);
  await expect(page.locator("#message")).toHaveValue("Keep the selected Payments draft.");
  expect((await control(request, "commands")).commands).toHaveLength(0);

  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await control(request, "reset");
  await login(page);
  await expect(page.locator(".session-card")).toHaveCount(5);
  await expect(page.locator("#filter-attention")).toHaveText("1");
  await page.locator("#session-search").fill("replacement");
  await expect(page.locator("#no-sessions")).toBeVisible();
  await page.locator("#clear-filters").click();
  await expect(page.locator(".session-card")).toHaveCount(5);
});

test("workspace hierarchy identifies sources and keeps wide-screen prose readable", async ({ page, request }, info) => {
  await control(request, "events", { type: "assistant.message", data: {
    content: `# Rollout notes\n\n## Verification\n\n${"Preserve the idempotency key across retries and keep the rollout reversible. ".repeat(12)}\n\n### Rollback\n\nKeep the previous retry budget available.\n\n\`\`\`js\nconst retryBudget = 3;\n\`\`\``,
  } });
  await login(page);
  await select(page);
  const rich = page.locator(".markdown").filter({ has: page.getByRole("heading", { name: "Rollout notes", exact: true }) });
  await expect(rich).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator(".card-source")).toHaveText(["herdr", "SDK", "SDK", "Process", "SDK"]);
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .card-source`)).toHaveAttribute("title", "Copilot SDK");
  await expect(page.locator(".session-card[aria-pressed=true] .card-title")).toHaveCSS("font-weight", "600");
  await expect(rich).toHaveCSS("font-size", "15px");
  await expect(rich.locator("h1")).toHaveCSS("font-size", "22px");
  await expect(rich.locator("h2")).toHaveCSS("font-size", "18px");
  await expect(rich.locator("h3")).toHaveCSS("font-size", "16px");
  const widths = await rich.evaluate((element) => ({
    full: element.getBoundingClientRect().width,
    prose: element.querySelector("p").getBoundingClientRect().width,
    code: element.querySelector(".code-block").getBoundingClientRect().width,
  }));
  expect(widths.prose).toBeLessThan(widths.full);
  expect(widths.code).toBeLessThan(widths.full);
  await page.screenshot({ path: info.outputPath("workspace-hierarchy-light.png") });
  await page.locator("#theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({ path: info.outputPath("workspace-hierarchy-dark.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#session-browser")).toBeVisible();
  await expect(page.locator(".card-source")).toHaveCount(5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("workspace-sources-mobile-dark.png") });
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator(".session-card[aria-pressed=true]")).toHaveAttribute("data-session-id", DOCS);
  await expect(page.locator("#session-panel")).not.toHaveClass(/is-open/);
});

test("one timeline renders sanitized messages together with tool calls and their details", async ({ page, context }, info) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await select(page);
  await expect(page.getByRole("heading", { name: "Retry strategy" })).toBeVisible();
  await expect(page.locator(".markdown table")).toBeVisible();
  await expect(page.locator(".markdown img, .markdown script, .markdown [onerror]")).toHaveCount(0);
  await expect(page.locator(".markdown a[href^='javascript:']")).toHaveCount(0);
  await expect(page.locator(".markdown a").filter({ hasText: "unsafe" })).toHaveCount(0);
  expect(await page.evaluate(() => window.__injected)).toBeUndefined();
  await page.getByRole("button", { name: "Copy code", exact: true }).click();
  await expect(page.locator("#toast")).toHaveText("Code copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("const retryBudget = 3;");
  await expect(page.locator("#events").getByRole("tab")).toHaveCount(0);
  await expect(page.locator(".tool-call")).toHaveCount(1);
  const tool = page.locator('.tool-call[data-tool-call-id="tool-1"]');
  await expect(tool.locator(".tool-name")).toHaveText("bash");
  await expect(tool).toHaveAttribute("data-tool-status", "Completed");
  await tool.locator(".tool-badge").hover();
  await expect(page.locator("#tool-preview")).toHaveCount(0);
  await tool.locator(".tool-badge").click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator("#tool-preview")).toBeHidden();
  await expect(page.locator('#tool-dialog [data-tool-field="arguments"] pre')).toContainText("npm test");
  await expect(page.locator('#tool-dialog [data-tool-field="output"] pre')).toContainText("No failures");
  await page.locator("#tool-dialog-close").click();
  await page.evaluate(async () => { await document.fonts.ready; });
  const typography = await page.locator(".markdown").evaluate((element) => {
    const style = getComputedStyle(element);
    const pane = document.querySelector("#events").getBoundingClientRect();
    const bounds = element.getBoundingClientRect();
    return {
      family: style.fontFamily,
      left: bounds.left - pane.left,
      right: pane.right - bounds.right,
      loaded: [...document.fonts].some((font) => font.family.includes("IBM Plex Sans") && font.status === "loaded"),
    };
  });
  expect(typography.family).toContain("IBM Plex Sans");
  expect(typography.loaded).toBeTruthy();
  expect(typography.left).toBe(16);
  expect(typography.right).toBe(46);
  await page.locator("#events").evaluate((element) => { element.scrollTop = -element.scrollHeight; });
  await page.locator("#toast").waitFor({ state: "hidden" });
  await page.screenshot({ path: info.outputPath("console-desktop.png"), fullPage: true });
  await page.locator("#theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("#theme-moon")).toBeVisible();
  await expect(page.locator("#theme-sun")).toBeHidden();
  const contrast = await page.locator("#theme-toggle").evaluate((element) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    const rgba = (color) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    };
    const over = (foreground, background) => foreground.slice(0, 3).map((value, index) =>
      value * foreground[3] / 255 + background[index] * (1 - foreground[3] / 255));
    const ancestry = [];
    for (let current = element; current; current = current.parentElement) ancestry.unshift(current);
    let background = [255, 255, 255];
    for (const current of ancestry) background = over(rgba(getComputedStyle(current).backgroundColor), background);
    const foreground = over(rgba(getComputedStyle(element).color), background);
    const luminance = (color) => {
      const components = color.map((channel) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return components[0] * 0.2126 + components[1] * 0.7152 + components[2] * 0.0722;
    };
    const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (values[0] + 0.05) / (values[1] + 0.05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
  await page.screenshot({ path: info.outputPath("console-dark.png"), fullPage: true });
  expect(errors).toEqual([]);
});

test("a tool completion updates its open dialog without duplicating or expanding the capsule", async ({ page, request }) => {
  await login(page);
  await select(page);
  await control(request, "events", {
    type: "tool.execution_start",
    data: { toolCallId: "live-call", toolName: "view", arguments: '{"path":"src/server.ts"}', detailsCaptured: true },
  });
  await refreshWorkspace(page);
  const tool = page.locator('.tool-call[data-tool-call-id="live-call"]');
  await expect(tool).toHaveAttribute("data-tool-status", "Running");
  await tool.locator(".tool-badge").click();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await tool.evaluate((element) => element.setAttribute("data-preserved", "yes"));
  await expect(page.locator('#tool-dialog [data-tool-field="arguments"] pre')).toContainText("src/server.ts");
  await control(request, "events", {
    type: "tool.execution_complete",
    data: { toolCallId: "live-call", success: false, error: "File is unavailable", detailsCaptured: true },
  });
  await expect(tool).toHaveAttribute("data-tool-status", "Failed");
  await expect(tool).toHaveCount(1);
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await expect(tool.locator(".tool-body")).toHaveCount(0);
  await expect(tool).toHaveAttribute("data-preserved", "yes");
  await expect(page.locator('#tool-dialog [data-tool-field="error"] pre')).toHaveText("File is unavailable");
});

test("drafts stay bound to sessions and restore automatically on a new generation", async ({ page, request }) => {
  await login(page);
  await select(page);
  await page.locator("#message").fill("Review this exact session only.");
  await select(page, "Documentation build");
  await expect(page.locator("#message")).toHaveValue("");
  await select(page);
  await expect(page.locator("#message")).toHaveValue("Review this exact session only.");
  await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "generation-2");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await expect(page.locator("#message")).toHaveValue("Review this exact session only.");
  await expect(page.locator("#generation-notice,#confirm-generation")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Retry strategy" })).toBeVisible();
  const state = await control(request, "commands");
  expect(state.commands).toHaveLength(0);
});

test("multiline keyboard submission produces one scoped command without a sent-message log", async ({ page, request }) => {
  await login(page);
  await select(page);
  const text = "Check the migration.\nPreserve the rollback path.";
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  await expect(page.locator("#composer-feedback")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const state = await control(request, "commands");
  expect(state.commands).toHaveLength(1);
  expect(state.commands[0]).toMatchObject({ sessionId: PAYMENTS, generation: "generation-1", kind: "prompt", text });
  await expect(page.locator("#message")).toHaveValue("");
});

test("interrupt requires confirmation and a changing target invalidates the dialog", async ({ page, request }) => {
  await login(page);
  await select(page);
  await page.locator("#interrupt").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Keep running" }).click();
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#interrupt").click();
  await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
  await expect(page.locator("#confirm-interrupt")).toBeDisabled();
  await expect(page.locator("#interrupt-error")).toBeVisible();
  await page.getByRole("button", { name: "Keep running" }).click();
  await page.locator("#interrupt").click();
  await page.locator("#confirm-interrupt").click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0]).toMatchObject({ kind: "interrupt", generation: "generation-2", sessionId: PAYMENTS });
});

test("long histories keep synchronizing while the reading window remains stable and virtualized", async ({ page, request }) => {
  test.setTimeout(60000);
  await control(request, "reset", { history: 1200 });
  await login(page);
  await select(page);
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", "500");
  expect(await page.locator("#events [data-sequence]").count()).toBeLessThanOrEqual(100);
  await page.locator("#events").hover();
  await page.mouse.wheel(0, -100000);
  await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-total-items"))).toBeGreaterThanOrEqual(1000);
  const before = Number(await page.locator("#events").getAttribute("data-synced-through") ?? 0);
  const reading = await page.locator("#events").evaluate((element) => ({ top: element.scrollTop, count: element.dataset.totalItems }));
  await control(request, "events", { prefix: "Live while reading" });
  await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-synced-through"))).toBeGreaterThan(before);
  expect(await page.locator("#events").getAttribute("data-total-items")).toBe(reading.count);
  await page.locator("#events").focus();
  await page.keyboard.press("End");
  await expect(page.locator("#events")).toContainText("Live while reading");
  expect(await page.locator("#events [data-sequence]").count()).toBeLessThanOrEqual(100);
  await expect(page.locator("#history-window, #pause-events")).toHaveCount(0);
});

test("network loss disables submission without discarding drafts; expired auth locks the console", async ({ page }) => {
  await login(page);
  await select(page);
  await page.getByLabel("Instruction", { exact: true }).fill("Keep this draft while offline");
  await page.route("**/api/sessions", (route) => route.abort("failed"));
  await openWorkspaceControls(page);
  await page.getByRole("button", { name: "Refresh sessions", exact: true }).click();
  await expect(page.locator("#connection-status")).toHaveClass(/reconnecting/);
  await expect(page.locator("#connection-notice")).toHaveCount(0);
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await expect(page.getByLabel("Instruction", { exact: true })).toHaveValue("Keep this draft while offline");
  await page.unroute("**/api/sessions");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await page.route("**/api/sessions", (route) => route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"expired"}' }));
  await page.getByRole("button", { name: "Refresh sessions", exact: true }).click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("");
});

test("unconfirmed submissions are reconciled without automatic resubmission", async ({ page }) => {
  await login(page);
  await select(page);
  let submissions = 0;
  await page.route("**/api/commands", (route) => { submissions++; return route.abort("failed"); });
  await page.getByLabel("Instruction", { exact: true }).fill("Do not retry me automatically");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#command-feedback")).toContainText("unconfirmed");
  await expect(page.locator("#message")).toHaveValue("");
  await page.waitForTimeout(2400);
  expect(submissions).toBe(1);
});

test("read-only sources stay non-controllable and large registries render an initial bounded page", async ({ page, request }) => {
  await control(request, "reset", { manySessions: 150 });
  await login(page);
  await expect(page.locator(".session-card")).toHaveCount(100);
  await page.getByLabel("Search sessions", { exact: true }).fill("Migration review");
  await select(page, "Migration review");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await expect(page.locator("#interrupt")).toBeHidden();
  await expect(page.locator("#terminal-warning")).toBeVisible();
  await expect(page.locator("#previous-user")).toBeHidden();
  await expect(page.locator("#next-user")).toBeHidden();
  await page.getByLabel("Allow terminal controls for this selection", { exact: true }).check();
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
});

test("primary source presentation never silently retargets a selected session or draft", async ({ page, request }) => {
  await control(request, "reset", { duplicateSources: true });
  await login(page);
  await expect(page.locator(".session-card")).toHaveCount(5);
  await select(page);
  await page.locator("#message").fill("Keep this draft bound to the SDK session");
  await openOptions(page, "registry-options");
  await page.locator("#secondary-sources").check();
  await expect(page.locator(".session-card")).toHaveCount(7);
  await select(page, "Payments terminal");
  await openOptions(page, "registry-options");
  await page.locator("#secondary-sources").uncheck();
  await expect(page.locator(".session-card")).toHaveCount(5);
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments terminal");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  await select(page);
  await expect(page.locator("#message")).toHaveValue("Keep this draft bound to the SDK session");
  await openOptions(page, "registry-options");
  await page.locator("#source-filter").selectOption("process");
  await expect(page.locator(".session-card")).toHaveCount(2);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("session details remain on demand at all sizes and keep keyboard focus contained", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await login(page);
  await select(page);
  await expect(page.locator("#session-inspector")).toBeHidden();
  await expect(page.locator("#inspector-toggle")).toHaveCount(0);
  await page.getByRole("button", { name: "Session actions" }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-dialog")).toBeVisible();
  await expect(page.locator("#target-source")).toHaveText("Copilot SDK");
  await expect(page.locator("#target-pid")).toHaveText("PID 4201");
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.activeElement.closest('[role="dialog"]')?.id)).toBe("inspector-dialog");
  await page.keyboard.press("Escape");
  await expect(page.locator("#inspector-dialog")).toBeHidden();
  await expect(page.getByRole("button", { name: "Session actions" })).toBeFocused();
  await page.getByRole("button", { name: "Session actions" }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.locator("#inspector-dialog")).toBeVisible();
  await page.locator("#inspector-close").click();
  await expect(page.locator("#session-inspector")).toBeHidden();
  await expect(page.getByRole("button", { name: "Session actions" })).toBeFocused();
});

test("the default interface chrome is compact, monochrome and free of left accent strips", async ({ page, request }) => {
  await login(page);
  await select(page);
  await expect(page.locator("#session-inspector")).toBeHidden();
  await expect(page.locator("#event-search, #search-toggle, #target-title")).toHaveCount(0);
  await expect(page.locator(".source-tag, .status-dot, .overview, .target-meta")).toHaveCount(0);
  await expect(page.locator("#character-count")).toBeHidden();
  await expect(page.locator("#composer-target")).toBeHidden();
  await expect(page.locator("#history-footer")).toBeHidden();
  await expect(page.locator("#load-more")).toHaveCount(0);
  const inspect = () => page.evaluate(() => {
    const selectors = [".topbar", ".session-card", ".session-card[aria-pressed=true]", ".workspace-tabs", ".history-panel", ".composer", ".button", ".markdown", "#message"];
    const colors = [];
    const decorations = [];
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        const style = getComputedStyle(element);
        for (const property of ["color", "backgroundColor", "borderTopColor", "borderLeftColor"]) {
          const values = style[property].match(/[\d.]+/g)?.slice(0, 3).map(Number);
          if (values) colors.push(values);
        }
        decorations.push({
          left: style.borderLeftWidth, right: style.borderRightWidth,
          shadow: style.boxShadow,
          before: getComputedStyle(element, "::before").content,
          after: getComputedStyle(element, "::after").content,
        });
      }
    }
    return {
      colors, decorations,
      toolbarHeight: document.querySelector("#workspace-tabs").getBoundingClientRect().height,
      headerCount: document.querySelectorAll(".topbar").length,
    };
  });
  for (const theme of ["light", "dark"]) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    const appearance = await inspect();
    for (const color of appearance.colors) expect(color[0] === color[1] && color[1] === color[2]).toBeTruthy();
    for (const decoration of appearance.decorations) {
      expect(decoration.shadow).toBe("none");
      expect(decoration.left).toBe(decoration.right);
      expect(["none", "normal"]).toContain(decoration.before);
      expect(["none", "normal"]).toContain(decoration.after);
    }
    expect(appearance.toolbarHeight).toBeLessThanOrEqual(58);
    expect(appearance.headerCount).toBe(1);
  }
  await page.locator("#session-search").focus();
  const focus = await page.locator("#session-search").evaluate(element => {
    const style = getComputedStyle(element);
    return { width: parseFloat(style.outlineWidth), shadow: style.boxShadow };
  });
  expect(focus.width).toBe(0);
  expect(focus.shadow).toBe("none");
  await control(request, "session", { id: PAYMENTS, patch: { title: "A long session title that must not consume additional heading rows ".repeat(6) } });
  await refreshWorkspace(page);
  await expect(page.locator(".session-card[aria-pressed=true] .card-title")).toContainText("A long session title");
  await page.setViewportSize({ width: 390, height: 844 });
  const compact = await inspect();
  expect(compact.toolbarHeight).toBeLessThanOrEqual(58);
  expect(compact.headerCount).toBe(1);
});

test("mobile navigation and desktop keyboard access have no horizontal overflow", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await select(page);
  await expect(page.locator("#session-browser")).not.toBeVisible();
  await expect(page.getByRole("heading", { name: "Retry strategy" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: info.outputPath("console-mobile.png"), fullPage: true });
  await page.getByRole("button", { name: "Show sessions", exact: true }).click();
  await expect(page.getByLabel("Search sessions", { exact: true })).toBeVisible();
  await select(page, "Documentation build");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator("#sessions-tab").focus();
  await page.keyboard.press("/");
  await expect(page.getByLabel("Search sessions", { exact: true })).toBeFocused();
  await expect(page.locator("#event-search")).toHaveCount(0);
  await expect(page.locator("#previous-user, #next-user")).toHaveCount(0);
  expect((await control(page.request, "commands")).commands).toHaveLength(0);
});

test("empty message envelopes disappear and assistant headings are grouped per user turn", async ({ page, request }) => {
  await control(request, "reset", { messageShapes: true });
  await login(page);
  await select(page);
  await expect(page.locator("#events")).toContainText("First public chunk.");
  await expect(page.locator("#events")).toContainText("Second public chunk.");
  await expect(page.locator("#events")).toContainText("Final public chunk.");
  await expect(page.locator("#events")).toContainText("1 attachment");
  await expect(page.locator(".event.assistant .event-label")).toHaveText(["Copilot", "Copilot"]);
  await expect(page.locator(".event.agent-message")).toHaveCount(0);
  await expect(page.locator("#events")).not.toContainText("Agent routing");
  await expect(page.locator("#events")).not.toContainText("Subagent instructions");
  await expect(page.locator(".event.assistant")).toHaveCount(4);
  await expect(page.locator(".tool-call")).toHaveCount(1);
  await expect(page.locator("#events")).not.toContainText("never-render-reasoning");
  await expect(page.locator("#events")).not.toContainText("/private/sketch.png");
  await expect(page.locator("#events")).not.toContainText("(No message content)");
  await expect(page.locator("#event-search")).toHaveCount(0);
  await expect(page.locator(".session-card[aria-pressed=true] .session-indicator")).toHaveAttribute("aria-label", "Working");
  await expect(page.locator(".overview-marker")).toHaveCount(2);
  await openUserIndex(page);
  const markers = await page.locator(".message-marker").evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().top));
  expect(Math.abs(markers[0] - markers[1])).toBeGreaterThanOrEqual(60);
  expect(Math.abs(markers[0] - markers[1])).toBeLessThanOrEqual(80);
  await expect(page.locator(".event.assistant")).toHaveCount(4);
});

test("the independent user index jumps to unloaded history and keeps receiving new user messages", async ({ page, request }) => {
  await control(request, "reset", { navigation: true });
  await login(page);
  await select(page);
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", /[1-9]/);
  await expect(page.locator('[data-user-message="true"]')).toHaveCount(0);
  await expect(page.locator(".overview-marker")).toHaveCount(3);
  await openUserIndex(page);
  await page.getByRole("button", { name: /Jump to user message: User request 3/ }).click();
  await expect(page.locator('[data-user-message="true"]')).toContainText("User request 3");
  await openUserIndex(page);
  await page.getByRole("button", { name: /Jump to user message: User request 2/ }).click();
  await expect(page.locator('[data-user-message="true"]')).toContainText("User request 2");
  await control(request, "events", { type: "user.message", prefix: "Newest user request" });
  await openUserIndex(page);
  await expect(page.getByRole("button", { name: /Jump to user message: Newest user request/ })).toBeVisible();
  await expect(page.locator('[data-user-message="true"]')).toContainText("User request 2");
  await page.getByRole("button", { name: /Jump to user message: Newest user request/ }).click();
  await expect(page.locator('[data-user-message="true"]')).toContainText("Newest user request");
  await expect(page.locator(".user-anchor-active")).toHaveCSS("margin", "0px");
  const offset = await page.locator('[data-user-message="true"]').evaluate((element) =>
    element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
  expect(Math.abs(offset)).toBeLessThan(20);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390]) {
  test(`flat highlights preserve text alignment without extra margins at ${width}px`, async ({ page, request }, info) => {
    await control(request, "events", { type: "user.message", prefix: `Alignment sample ${"A longer user message keeps its existing line breaks. ".repeat(10)}` });
    await page.setViewportSize({ width, height: 1000 });
    await login(page);
    await select(page);
    const message = page.locator(".event.user").filter({ hasText: "Alignment sample" });
    await expect(message).toBeVisible();
    await page.evaluate(async () => { await document.fonts.ready; });
    const geometry = () => message.evaluate((element) => {
      const article = element.getBoundingClientRect();
      const content = element.querySelector(".event-content").getBoundingClientRect();
      const heading = element.querySelector(".event-header").getBoundingClientRect();
      return {
        left: content.left, width: content.width, height: content.height,
        headingLeft: heading.left, insetTop: content.top - article.top, articleHeight: article.height,
      };
    });
    const before = await geometry();
    await page.getByRole("button", { name: /Jump to user message: Alignment sample/ }).click();
    await expect(message).toHaveClass(/user-anchor-active/);
    expect(await geometry()).toEqual(before);
    await expect(message).toHaveCSS("padding", "8px 46px 8px 16px");
    const decoration = await message.evaluate((element) => {
      const style = getComputedStyle(element);
      const viewport = document.querySelector("#events");
      return {
        margin: style.margin, radius: style.borderRadius, pseudo: getComputedStyle(element, "::before").content,
        overflow: viewport.scrollWidth > viewport.clientWidth,
        otherLeft: [...viewport.querySelectorAll(".event.user .event-content, .markdown")].map((item) => item.getBoundingClientRect().left),
      };
    });
    expect(decoration.margin).toBe("0px");
    expect(decoration.radius).toBe("0px");
    expect(decoration.pseudo).toBe("none");
    expect(decoration.overflow).toBe(false);
    for (const left of decoration.otherLeft) expect(left).toBe(before.left);
    await page.screenshot({ path: info.outputPath("aligned-message-highlight.png") });
  });
}

test("login survives reload and another tab, while explicit sign-out revokes the browser session", async ({ page, context }) => {
  await login(page);
  const cookie = (await context.cookies()).find((item) => item.name === "abr_session");
  expect(cookie).toBeTruthy();
  expect(cookie.httpOnly).toBeTruthy();
  expect(cookie.sameSite).toBe("Strict");
  expect(cookie.expires).toBeGreaterThan(Date.now() / 1000 + 29 * 86400);
  expect(cookie.value).not.toBe(TEST_TOKEN);
  expect(await page.evaluate(() => document.cookie)).not.toContain("abr_session");
  await page.reload();
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator(".topbar")).toBeVisible();
  await openWorkspaceControls(page);
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  const other = await context.newPage();
  await other.goto("/");
  await expect(other.locator("#app")).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(other.locator("#auth-screen")).toBeVisible();
  await expect(page.locator(".topbar")).toBeHidden();
  await expect(other.locator(".topbar")).toBeHidden();
  await page.reload();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#app")).toBeHidden();
  await expect(page.locator(".topbar")).toBeHidden();
  expect((await context.cookies()).some((item) => item.name === "abr_session")).toBeFalsy();
  await other.close();
});

test("the connection dot reports actual websocket round-trip latency and theme is icon-only", async ({ page }) => {
  const sockets = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  await login(page);
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await expect(page.locator("#connection-status")).toBeHidden();
  await expect(page.locator("#connection-status")).toHaveAttribute("title", /WebSocket latency: \d+ ms/);
  expect(sockets.some((url) => url.endsWith("/bridge/browser"))).toBeTruthy();
  expect((await page.locator("#theme-toggle").innerText()).trim()).toBe("");
  await page.locator("#theme-toggle").click();
  await expect(page.locator("#theme-moon")).toBeVisible();
});

test("message scrollbar stays on the right with grouped markers and left-side previews", async ({ page, request }, info) => {
  await control(request, "reset", { messageShapes: true });
  await login(page);
  await select(page);
  const markers = page.locator(".overview-marker");
  await expect(markers).toHaveCount(2);
  const gap = await markers.evaluateAll((elements) => elements[1].getBoundingClientRect().top - elements[0].getBoundingClientRect().top);
  expect(gap).toBeGreaterThanOrEqual(12);
  const track = page.locator("#user-overview");
  await track.focus();
  await track.press("Home");
  await expect(page.locator("#user-message-preview")).toBeVisible();
  await expect(page.locator("#user-preview-text")).toHaveText("Original request");
  const bounds = await page.evaluate(() => ({
    rail: document.querySelector("#user-message-rail").getBoundingClientRect().left,
    events: document.querySelector("#events").getBoundingClientRect().right,
    preview: document.querySelector("#user-message-preview").getBoundingClientRect().right,
    marker: document.querySelector(".overview-marker").getBoundingClientRect().left,
    railWidth: document.querySelector("#user-message-rail").getBoundingClientRect().width,
  }));
  expect(bounds.rail).toBeGreaterThanOrEqual(bounds.events - 32);
  expect(bounds.rail).toBeLessThan(bounds.events);
  expect(bounds.railWidth).toBeLessThanOrEqual(32);
  expect(bounds.preview).toBeLessThan(bounds.marker);
  await page.screenshot({ path: info.outputPath("user-message-preview.png"), fullPage: true });
  await track.press("End");
  await expect(page.locator("#user-preview-text")).toHaveText("1 attachment");
  await track.press("Enter");
  await expect(page.locator("#user-message-preview")).toBeHidden();
  await expect(page.locator("#user-message-rail")).toBeVisible();
  await expect(page.locator(".user-anchor-active")).toContainText("1 attachment");
});

test("the workspace has focused navigation and an inset composer without page overflow", async ({ page }) => {
  await login(page);
  await select(page);
  await expect(page.locator("#load-more, #jump-latest")).toHaveCount(0);
  await expect(page.locator(".topbar")).toHaveCount(1);
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(page.locator("#workspace-tabs [role=tab]")).toHaveText(["Sessions", "Machines"]);
  await expect(page.locator("#target-title, #event-search, #search-toggle, .side-rail")).toHaveCount(0);
  const composer = await page.locator(".composer").evaluate((element) => ({
    border: getComputedStyle(element).borderTopWidth,
    bottom: getComputedStyle(element).borderBottomWidth,
    left: getComputedStyle(element).borderLeftWidth,
    right: getComputedStyle(element).borderRightWidth,
    radius: getComputedStyle(element).borderRadius,
    outline: getComputedStyle(element.querySelector("textarea")).outlineWidth,
    rowBackground: getComputedStyle(element.querySelector(".compose-row")).backgroundColor,
  }));
  expect(composer).toEqual({ border: "1px", bottom: "1px", left: "1px", right: "1px", radius: "10px", outline: "0px", rowBackground: "rgba(0, 0, 0, 0)" });
  const bounds = await page.evaluate(() => ({ left: document.querySelector("#session-panel").getBoundingClientRect().right, right: document.querySelector("#workspace").getBoundingClientRect().left }));
  expect(bounds.left).toBe(bounds.right);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await expect(page.locator("#workspace-tabs")).toBeVisible();
});
