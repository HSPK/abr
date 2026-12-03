import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, setCompletionWatch, expandSessionProjects } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, select = true) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await expandSessionProjects(page);
  if (select) await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
async function menu(page, id, action) {
  if (!await page.locator("#session-panel").isVisible()) await page.locator("#sessions-tab").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${id}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}
async function save(page) {
  await page.locator("#annotation-dialog").getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("#annotation-dialog")).toHaveCount(0);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("desktop sidebar still highlights hover and keyboard focus without selecting", async ({ page }, info) => {
  await login(page);
  const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  await docs.hover();
  await expect(docs).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(docs).toHaveAttribute("aria-pressed", "false");
  await page.mouse.move(1300, 900);
  await page.locator("#session-add").focus();
  await page.keyboard.press("Tab");
  await docs.focus();
  expect(await docs.evaluate(element => element.matches(":focus-visible"))).toBe(true);
  await expect(docs).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(docs).toHaveAttribute("aria-pressed", "false");
  await page.screenshot({ path: info.outputPath("sidebar-keyboard-focus.png"), animations: "disabled" });
});

for (const width of [1440, 390]) test(`context menus omit notification controls and preserve existing preferences at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await setCompletionWatch(page, true);
  await page.locator("#message").fill("Keep this draft while using context menus.");
  let writes = 0;
  page.on("request", request => {
    if (request.method() === "PUT" && new URL(request.url()).pathname.endsWith("/annotations")) writes++;
  });
  const trigger = page.getByRole("button", { name: "Session actions", exact: true });
  await trigger.click();
  const actions = page.getByRole("menu", { name: "Actions" });
  await expect(actions).toBeVisible();
  await expect(actions.getByRole("menuitemcheckbox", { name: "Notify when finish", exact: true })).toHaveCount(0);
  await expect(actions.getByRole("menuitem", { name: "Restart session", exact: true })).toBeDisabled();
  await expect(actions.getByRole("menuitem", { name: "Mark as unread", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("session-menu.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  for (const selector of ["#workspace-tabs", "#spaces-tab svg", "#workspace-menu-toggle"]) {
    const target = page.locator(selector);
    await target.click({ button: "right", position: { x: 2, y: 2 } });
    await expect(actions).toHaveCount(0);
    expect(await target.evaluate(element => element.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true,
    })))).toBe(false);
  }
  for (const selector of [".conversation-heading", "#session-panel .sidebar-toolbar"]) {
    const target = page.locator(selector);
    if (await target.isVisible()) {
      await target.click({ button: "right", position: { x: 4, y: 4 } });
      await expect(actions).toHaveCount(0);
    }
  }
  await page.locator("#spaces-tab").focus();
  await page.keyboard.press("Shift+F10");
  await expect(actions).toHaveCount(0);
  await expect(page.locator("#spaces-tab")).toHaveAttribute("aria-selected", "false");
  await page.screenshot({ path: info.outputPath("tabs-without-menu.png"), animations: "disabled" });
  await expect(page.locator("#message")).toHaveValue("Keep this draft while using context menus.");
  expect((await (await page.request.get("/api/sessions")).json()).annotations[PAYMENTS].notifyWhenFinish).toBe(true);
  expect(writes).toBe(0);
  expect((await control(page.request, "commands")).commands).toHaveLength(0);
});

test("extension-only grouped chat list and vertical navigation replace the page header", async ({ page, request }) => {
  await control(request, "session", { id: DOCS, patch: { cwd: "/workspace/services/payments-api" } });
  await login(page, false);
  await expect(page).toHaveTitle("Agent Bridge");
  await expect(page.locator('link[rel="icon"][type="image/png"]')).toHaveAttribute("href", "/assets/abr-favicon.png");
  await expect(page.locator("header:visible, .topbar")).toHaveCount(0);
  await expect(page.locator("#workspace-tabs")).toHaveAttribute("aria-orientation", "vertical");
  await expect(page.locator(".session-card")).toHaveCount(3);
  await expect(page.locator('.session-card[data-session-id*=":herdr:"], .session-card[data-session-id*=":process:"]')).toHaveCount(0);
  const group = page.locator('.project-group[data-project="/workspace/services/payments-api"]');
  await expect(group.locator(".session-card")).toHaveCount(2);
  await expect(group.locator(".project-name")).toHaveText("payments-api");
  await expect(page.locator(".session-card .card-path, .session-card .card-machine, .session-card .session-tags")).toHaveCount(0);
  await expect(page.locator(".session-card .session-avatar, .session-card .session-source-icon")).toHaveCount(0);
  await expect(page.locator(".session-card .session-leading .session-indicator")).toHaveCount(3);
  const positions = await page.locator("#workspace-tabs button").evaluateAll(items => items.map(item => item.getBoundingClientRect()));
  expect(new Set(positions.map(rect => rect.x)).size).toBe(1);
  expect(positions[0].y).toBeLessThan(positions[1].y);
  expect(positions[1].y).toBeLessThan(positions[2].y);
  await group.locator(".project-toggle").click();
  await expect(group.locator(".session-card").first()).toBeHidden();
  await group.locator(".project-toggle").click();
  await expect(group.locator(".session-card").first()).toBeVisible();
  const inventory = await page.request.get("/api/sessions");
  expect((await inventory.json()).sessions.every(session => session.adapter === "extension")).toBe(true);
});

test("same-named project folders stay separate without adding path prefixes", async ({ page, request }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await control(request, "session", { id: DOCS, patch: { cwd: "/workspace/documentation/payments-api" } });
  await login(page, false);
  const original = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  await original.evaluate(element => { window.originalProjectCard = element; });
  await expect(page.locator('.project-group[data-project="/workspace/services/payments-api"] .project-name')).toHaveText("payments-api");
  await expect(page.locator('.project-group[data-project="/workspace/documentation/payments-api"] .project-name')).toHaveText("payments-api");
  expect(await page.locator(".project-toggle").first().getAttribute("title")).toBeNull();
  const bounds = await page.evaluate(() => ({
    toolbar: document.querySelector(".sidebar-toolbar").getBoundingClientRect().bottom,
    project: document.querySelector(".project-toggle").getBoundingClientRect().top,
  }));
  expect(bounds.project - bounds.toolbar).toBeGreaterThanOrEqual(4);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.locator("#sessions-tab").click();
  for (const label of await page.locator(".project-name").all()) {
    await expect(label).toHaveCSS("white-space", "nowrap");
    await expect(label).toHaveCSS("text-overflow", "ellipsis");
    expect(await label.evaluate(element => element.getBoundingClientRect().height)).toBeLessThanOrEqual(20);
  }
  await control(request, "session", { id: DOCS, patch: { cwd: "/workspace/docs" } });
  await expect(page.locator('.project-group[data-project="/workspace/services/payments-api"] .project-name')).toHaveText("payments-api");
  expect(await original.evaluate(element => element === window.originalProjectCard)).toBe(true);
  expect(errors).toEqual([]);
});

test("reduced motion disables decorative transitions without removing keyboard focus feedback", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await login(page);
  await menu(page, DOCS, "Rename");
  await expect(page.locator("#annotation-dialog")).toHaveCSS("animation-name", "none");
  await page.keyboard.press("Escape");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).focus();
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"]`)).toHaveCSS("transition-duration", "0s");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveCSS("animation-name", "none");
});

test("right-click rename and tags persist across browsers without renaming Copilot or switching the active draft", async ({ page, context }) => {
  await login(page);
  await page.locator("#message").fill("Keep my active Payments draft.");
  await menu(page, DOCS, "Rename");
  await expect(page.locator("#session-name")).toHaveValue("Documentation build");
  await page.locator("#session-name").fill("Docs <review>");
  await save(page);
  const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  await expect(docs.locator(".card-title")).toHaveText("Docs <review>");
  await expect(docs.locator("review")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("Keep my active Payments draft.");
  await menu(page, DOCS, "Edit tags");
  await page.locator("#session-tags").fill("work, triage");
  await save(page);
  const other = await context.newPage();
  await other.goto("/");
  await expect(other.locator(`.session-card[data-session-id="${DOCS}"] .card-title`)).toHaveText("Docs <review>");
  await other.locator("#session-search").fill("triage");
  await expect(other.locator(".session-card")).toHaveCount(1);
  const inventory = await (await page.request.get("/api/sessions")).json();
  expect(inventory.sessions.find(session => session.id === DOCS).title).toBe("Documentation build");
  expect(inventory.annotations[DOCS]).toEqual({ name: "Docs <review>", tags: ["work", "triage"], revision: 2 });
  await page.reload();
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"] .card-title`)).toHaveText("Docs <review>");
  await other.close();
});

test("concurrent metadata edits require explicit reload rather than overwriting a newer browser", async ({ page, context }) => {
  await login(page);
  const other = await context.newPage();
  await other.goto("/");
  await expect(other.locator("#app")).toBeVisible();
  await menu(page, DOCS, "Rename");
  await page.locator("#session-name").fill("First browser name");
  await menu(other, DOCS, "Edit tags");
  await other.locator("#session-tags").fill("review");
  await save(page);
  await other.locator("#annotation-dialog").getByRole("button", { name: "Save", exact: true }).click();
  await expect(other.locator("#annotation-error")).toContainText("Reload");
  await expect(other.locator("#annotation-dialog").getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await other.getByRole("button", { name: "Reload latest", exact: true }).click();
  await expect(other.locator("#session-tags")).toHaveValue("");
  await other.locator("#session-tags").fill("review");
  await save(other);
  const inventory = await (await page.request.get("/api/sessions")).json();
  expect(inventory.annotations[DOCS]).toEqual({ name: "First browser name", tags: ["review"], revision: 2 });
  await other.close();
});

test("message context menus copy public content and code while input fields keep their native menu", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await expect(page.locator(".event.assistant")).toBeVisible();
  await page.locator(".event.assistant .markdown p").first().dblclick();
  await expect(page.getByRole("menu", { name: "Actions" })).toHaveCount(0);
  expect(await page.evaluate(() => getSelection()?.toString().length)).toBeGreaterThan(0);
  await page.locator(".event.assistant .markdown p").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy message", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("## Retry strategy");
  await page.locator(".code-block pre").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy code", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("const retryBudget = 3;");
  await page.locator("#message").click({ button: "right" });
  await expect(page.getByRole("menu", { name: "Actions" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  const card = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  await card.focus();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "Rename", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(card).toBeFocused();
});

for (const touch of [false, true]) {
  test.describe(touch ? "touch menu dismissal" : "mouse menu dismissal", () => {
    test.use({ hasTouch: touch, viewport: { width: touch ? 390 : 1440, height: 1000 } });
    test("outside interaction closes context and three-dot menus without stealing focus", async ({ page }) => {
      await login(page);
      const actions = page.getByRole("menu", { name: "Actions" });
      await page.locator(".event.user").first().click({ button: "right" });
      await expect(actions).toBeVisible();
      const blank = page.locator(".conversation-heading");
      if (touch) await blank.tap({ position: { x: 8, y: 8 } });
      else await blank.click({ position: { x: 8, y: 8 } });
      await expect(actions).toHaveCount(0, { timeout: 1500 });
      const trigger = page.getByRole("button", { name: "Session actions", exact: true });
      if (touch) await trigger.tap();
      else await trigger.click();
      await expect(actions).toBeVisible();
      if (touch) await page.locator("#message").tap();
      else await page.locator("#message").click();
      await expect(actions).toHaveCount(0);
      await expect(page.locator("#message")).toBeFocused();
      await trigger.click();
      await expect(actions).toBeVisible();
      await page.locator("#machines-tab").click();
      await expect(actions).toHaveCount(0);
      await expect(page.locator("#machines-page")).toBeVisible();
    });

    test("switching from the panel menu to session actions does not restore stale focus", async ({ page }) => {
      await login(page);
      if (!touch) await page.getByRole("button", { name: "Session tools", exact: true }).click();
      const choice = page.getByRole("button", { name: "Choose session panel", exact: true });
      const trigger = page.getByRole("button", { name: "Session actions", exact: true });
      if (touch) await choice.tap();
      else await choice.click();
      const panels = page.locator('[role="menu"][aria-label="Session panels"]');
      await expect(panels).toBeVisible();
      if (touch) await trigger.tap();
      else await trigger.click();
      await expect(panels).toHaveCount(0);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect(page.getByRole("menuitem", { name: "Info", exact: true })).toBeVisible();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu", { name: "Actions", exact: true })).toHaveCount(0);
      await expect(trigger).toBeFocused();
    });
  });
}

test("notification navigation reflects native attention and never invents task completion", async ({ page, request }) => {
  await login(page);
  await page.locator("#message").fill("Keep this draft.");
  await control(request, "session", { id: DOCS, patch: { activity: "waiting_input" } });
  await expect(page.locator("#notifications-tab .notification-dot")).toBeVisible();
  await page.locator("#notifications-tab").click();
  await expect(page.locator("#notifications-page")).toBeVisible();
  await expect(page.locator("#session-panel")).toBeHidden();
  await expect(page.locator(".notification-item")).toHaveCount(1);
  await page.locator(".notification-item").click();
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Documentation build");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("Keep this draft.");
  await control(request, "session", { id: DOCS, patch: { activity: "idle" } });
  await expect(page.locator("#notifications-tab .notification-dot")).toHaveCount(0);
});

for (const width of [390, 320]) {
  test(`rail, grouped drawer and settings work without page overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await login(page);
    await expect(page.locator("#session-panel")).toBeHidden();
    await page.locator("#sessions-tab").click();
    await expect(page.locator("#session-panel")).toBeVisible();
    await expect(page.locator("#workspace-pages")).toHaveAttribute("inert", "");
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await expect(page.locator("#workspace-pages")).not.toHaveAttribute("inert");
    await page.locator("#machines-tab").click();
    await expect(page.locator("#machines-page")).toBeVisible();
    await page.locator("#workspace-menu-toggle").click();
    await expect(page.locator("#settings-page")).toBeInViewport({ ratio: 1 });
    await page.locator("#theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect(await page.locator(".session-card[aria-pressed=true]").evaluate(element => getComputedStyle(element).color)).toBe("rgb(237, 237, 237)");
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.locator("#navigation-rail").evaluate(element => element.getBoundingClientRect().height)).toBe(52);
    await expect(page.locator("#workspace-tabs")).toHaveAttribute("aria-orientation", "horizontal");
    await page.locator("#sessions-tab").click();
    await expect(page.locator(".project-group")).toHaveCount(3);
  });
}
