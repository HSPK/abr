import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, expandSessionProjects } from "./fixtures.mjs";
import { expectDisclosure, openSidebar } from "./panels.mjs";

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
  await openSidebar(page);
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${id}"]`).click({ button: "right" });
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}
async function save(page) {
  await page.locator("#annotation-dialog").getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("#annotation-dialog")).toHaveCount(0);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("one sidebar keeps the active draft across independent groups and project details", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await login(page, false);
  const rail = page.locator("#navigation-rail");
  await page.screenshot({ path: info.outputPath("workspace-empty.png"), animations: "disabled" });
  await rail.getByRole("button", { name: "Global search" }).click();
  await expect(page.locator("#global-search-input")).toBeFocused();
  await page.keyboard.press("Escape");
  await page.locator("#session-add").click();
  await expect(page.locator("#message")).toBeEditable();
  await expect(page.locator("#new-session-dialog")).toBeHidden();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this workspace draft");
  await expect(page.locator("#app .inventory-sidebar")).toHaveCount(1);
  await expect(page.locator("#session-panel .group-toggle")).toHaveText(["Projects", "Machines", "Connections"]);
  const bounds = await page.locator("#workspace").boundingBox();
  for (const group of ["machines", "connections"]) {
    await page.locator(`#${group}-tab`).click();
    await expect(page.locator(`#${group}-group .inventory-row`).first()).toBeVisible();
    expect(await page.locator("#workspace").boundingBox()).toEqual(bounds);
    await expect(page.locator("#message")).toHaveValue("Keep this workspace draft");
  }
  const project = page.locator('#session-list [data-project="/workspace/docs"] .project-open');
  await project.press("Enter");
  await expect(page.locator("#project-page")).toBeVisible();
  await page.locator("#machines-tab").click();
  await page.reload();
  await expect(project).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#machines-tab")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#connections-tab")).toHaveAttribute("aria-expanded", "true");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("Keep this workspace draft");
  await expect(page.locator("#events")).toContainText("Retry strategy");
  const message = page.locator("#events .event.user").first();
  await expect(message).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(message).toHaveCSS("border-radius", "0px");
  await page.screenshot({ path: info.outputPath("workspace-active.png"), animations: "disabled" });
});

test("Settings replaces the workspace sidebar and restores its collapsed state on Escape", async ({ page }) => {
  await login(page);
  await page.locator("#session-pin").click();
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.locator("#sidebar-trigger").hover();
  await expect(page.locator("#session-panel")).toBeVisible();
  await page.locator("#workspace-menu-toggle").click();
  await expect(page.locator("#settings-page")).toBeVisible();
  await expect(page.locator("#session-panel")).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Settings navigation" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#message")).toBeVisible();
  await expect(page.locator("#sidebar-trigger")).toBeFocused();
});

test("collapsing the sidebar leaves only the workspace and hover previews the complete sidebar", async ({ page }) => {
  await login(page);
  const list = page.locator("#session-panel");
  const expanded = await list.boundingBox();
  const workspace = page.locator("#workspace");
  const widths = await workspace.evaluateHandle(element => {
    const samples = new Set([element.clientWidth]);
    const observer = new ResizeObserver(() => samples.add(element.clientWidth));
    observer.observe(element);
    return { samples, observer };
  });
  await page.locator("#session-pin").click();
  await expect(list).toBeHidden();
  expect((await workspace.boundingBox()).x).toBe(0);
  expect(await widths.evaluate(({ samples, observer }) => {
    observer.disconnect();
    return samples.size;
  })).toBe(2);
  await page.locator("#sidebar-trigger").hover();
  await expect(list).toHaveCSS("transform", "none");
  await expect(list.locator("#sessions-tab")).toBeVisible();
  expect((await workspace.boundingBox()).x).toBe(0);
  await page.locator("#session-pin").click();
  await expect(page.locator("#sidebar-trigger")).toBeHidden();
  await expect.poll(() => list.boundingBox()).toEqual(expanded);
});

test("inline session title edits preserve the caret, draft and original session across a switch", async ({ page }) => {
  await login(page);
  await page.locator("#message").fill("Unsent draft");
  const title = page.locator(".conversation-heading input");
  const writes = [];
  page.on("request", request => {
    if (request.method() === "PUT" && request.url().endsWith("/annotations")) writes.push(request.postDataJSON());
  });
  const initial = await title.boundingBox();
  await title.click({ position: { x: 12, y: 16 } });
  await expect(title).toBeFocused();
  const caret = await title.evaluate(el => el.selectionStart);
  expect(caret).toBeGreaterThan(0);
  expect(caret).toBeLessThan("Payments".length);
  await title.press("/");
  await expect(title).toBeFocused();
  expect(await title.boundingBox()).toEqual(initial);
  await title.press("Escape");
  await expect(title).toHaveValue("Payments API");
  await title.fill("支付 / Review");
  await title.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(title).toBeFocused();
  await expect(page).toHaveTitle("Payments API");
  expect(writes).toEqual([]);
  await title.press("Enter");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .card-title`)).toHaveText("支付 / Review");
  await expect(page).toHaveTitle("支付 / Review");
  await expect(page.locator("#message")).toHaveValue("Unsent draft");
  await title.fill("  ");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(title).toHaveValue("Documentation build");
  await expect(page).toHaveTitle("Documentation build");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .card-title`)).toHaveText("Payments API");
  expect(writes).toEqual([{ name: "支付 / Review", tags: [], revision: 0 }, { name: "", tags: [], revision: 1 }]);
});

test("an invalid session title reports locally and clears when editing resumes", async ({ page }) => {
  await login(page);
  const title = page.locator(".conversation-heading input");
  await title.fill("Invalid\u007ftitle");
  await title.press("Enter");
  await expect(page.locator("#session-title-error")).toContainText("control characters");
  await expect(page.locator("#toast")).toBeHidden();
  await title.focus();
  await expect(page.locator("#session-title-error")).toBeHidden();
  await expect(title).toHaveValue("Payments API");
});

test("inline title conflicts do not overwrite another editor's title or tags", async ({ page }) => {
  await login(page);
  const title = page.locator(".conversation-heading input");
  await title.fill("Local draft");
  const update = { name: "Other browser", tags: ["review"], revision: 0 };
  const response = await page.request.put(`/api/sessions/${encodeURIComponent(PAYMENTS)}/annotations`, {
    headers: { origin: new URL(page.url()).origin }, data: update,
  });
  expect(response.ok()).toBe(true);
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .card-title`)).toHaveText(update.name);
  await expect(title).toHaveValue("Local draft");
  await title.press("Enter");
  await expect(page.locator("#toast")).toContainText("changed elsewhere");
  await expect(title).toHaveValue(update.name);
  await title.fill("Reviewed");
  await title.press("Enter");
  await expect(title).toBeEnabled();
  const inventory = await (await page.request.get("/api/sessions")).json();
  expect(inventory.annotations[PAYMENTS]).toEqual({ name: "Reviewed", tags: ["review"], revision: 2 });
});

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

for (const width of [1440, 390]) test(`context menus preserve annotations and drafts at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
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
  await page.locator(".conversation-heading").click({ button: "right", position: { x: 4, y: 4 } });
  await expect(actions).toHaveCount(0);
  if (width === 390) await page.locator("#conversation-nav-toggle").click();
  await page.locator("#sessions-tab").click({ button: "right" });
  await expect(actions.getByRole("menuitem", { name: "Search sessions" })).toBeVisible();
  await page.keyboard.press("Escape");
  for (const selector of ["#navigation-rail .icon-search", "#workspace-menu-toggle"]) {
    const target = page.locator(selector);
    await target.click({ button: "right", position: { x: 2, y: 2 } });
    await expect(actions).toHaveCount(0);
    expect(await target.evaluate(element => element.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true,
    })))).toBe(false);
  }
  await page.locator("#sessions-group .sidebar-toolbar").click({ button: "right", position: { x: 4, y: 4 } });
  await expect(actions).toHaveCount(0);
  await page.locator("#workspace-menu-toggle").focus();
  await page.keyboard.press("Shift+F10");
  await expect(actions).toHaveCount(0);
  await expect(page.locator("#workspace-menu-toggle")).toHaveAttribute("aria-pressed", "false");
  await page.screenshot({ path: info.outputPath("tabs-without-menu.png"), animations: "disabled" });
  if (width === 390) await page.keyboard.press("Escape");
  await expect(page.locator("#message")).toHaveValue("Keep this draft while using context menus.");
  expect(writes).toBe(0);
  expect((await control(page.request, "commands")).commands).toHaveLength(0);
});

test("extension-only grouped chat list and vertical navigation replace the page header", async ({ page, request }) => {
  await control(request, "session", { id: DOCS, patch: { cwd: "/workspace/services/payments-api" } });
  await login(page, false);
  await expect(page).toHaveTitle("erga");
  await expect(page.locator('link[rel="icon"][type="image/png"]')).toHaveAttribute("href", "/assets/erga-favicon.png");
  await expect(page.locator("header:visible, .topbar")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Workspace" })).toBeVisible();
  await expect(page.locator(".session-card")).toHaveCount(3);
  await expect(page.locator('.session-card[data-session-id*=":herdr:"], .session-card[data-session-id*=":process:"]')).toHaveCount(0);
  const group = page.locator('.project-group[data-project="/workspace/services/payments-api"]');
  await expect(group.locator(".session-card")).toHaveCount(2);
  await expect(group.locator(".project-name")).toHaveText("payments-api");
  await expect(page.locator(".session-card .card-path, .session-card .card-machine, .session-card .session-tags")).toHaveCount(0);
  await expect(page.locator(".session-card .session-avatar, .session-card .session-source-icon")).toHaveCount(0);
  await expect(page.locator(".session-card .session-leading .session-indicator")).toHaveCount(3);
  const positions = await page.locator(".group-toggle").evaluateAll(items => items.map(item => item.getBoundingClientRect()));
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
  expect(bounds.project).toBe(bounds.toolbar);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.locator("#sidebar-trigger").click();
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

test("pointer toggles animate sidebar groups and folders in both directions unless motion is reduced", async ({ page }) => {
  await login(page);
  for (const [toggle, body] of [
    ["#machines-tab", "#machines-group"],
    [".project-toggle", ".project-sessions"],
  ]) {
    const button = page.locator(toggle).first(), list = page.locator(body).first();
    for (const reducedMotion of ["no-preference", "reduce"]) {
      await page.emulateMedia({ reducedMotion });
      const expanded = await button.getAttribute("aria-expanded") === "true";
      for (const open of [!expanded, expanded]) {
        await expectDisclosure(button, list, open, { reduced: reducedMotion === "reduce" });
        await expect(list).not.toHaveAttribute("data-folding");
        await expect(button).toHaveAttribute("aria-expanded", String(open));
      }
    }
  }
});

test("keyboard expansion reveals the full list immediately without animating its height", async ({ page }) => {
  await login(page);
  const sessions = page.locator("#sessions-tab");
  const group = page.locator("#sessions-group");
  const before = await group.boundingBox();
  for (const reducedMotion of ["no-preference", "reduce"]) {
    await page.emulateMedia({ reducedMotion });
    await sessions.press("Enter");
    await expect(sessions).toBeFocused();
    await expect(group).toBeHidden();
    await sessions.press("Enter");
    expect(await group.boundingBox()).toEqual(before);
    await expect(sessions).toBeFocused();
    await expect(page.locator("#session-list")).toBeVisible();
  }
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

test("a denied copy stays retryable in its menu without a toast", async ({ page }) => {
  await login(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new DOMException("Denied"); } } });
    document.execCommand = () => false;
  });
  await page.locator(".event.assistant .markdown p").first().click({ button: "right" });
  const item = page.getByRole("menuitem", { name: /Copy message/ });
  await item.click();
  await expect(item.getByRole("alert")).toHaveText("Copy failed");
  await expect(page.locator("#toast")).toBeHidden();
  await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text; }; });
  await item.click();
  await expect(item).toBeHidden();
  expect(await page.evaluate(() => window.copied)).toContain("## Retry strategy");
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

for (const width of [1440, 390, 320]) test(`keyboard metadata actions wait for Save and restore focus on cancel at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await openSidebar(page);
  const card = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  const writes = [];
  page.on("request", request => {
    if (request.method() === "PUT" && request.url().includes("/annotations")) writes.push(request.postDataJSON());
  });
  for (const [name, input] of [["Rename", "#session-name"], ["Edit tags", "#session-tags"]]) {
    await card.press("Shift+F10");
    const item = page.getByRole("menuitem", { name, exact: true });
    await expect(item).toBeVisible();
    const count = await page.getByRole("menuitem").count();
    for (let i = 0; i < count && !await item.evaluate(el => el.matches(":focus")); i++) await page.keyboard.press("ArrowDown");
    await expect(item).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(input)).toBeFocused();
    await page.locator(input).fill("Unsaved");
    await page.keyboard.press("Escape");
    await expect(page.locator("#annotation-dialog")).toHaveCount(0);
    await expect(card).toBeFocused();
    expect(writes).toHaveLength(0);
  }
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
      if (touch) await blank.tap({ position: { x: 8, y: 1 } });
      else await blank.click({ position: { x: 8, y: 1 } });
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
      if (touch) await page.locator("#conversation-nav-toggle").tap();
      await page.locator("#machines-tab").click();
      await expect(actions).toHaveCount(0);
      await expect(page.locator("#workspace")).toBeVisible();
      await page.locator(".machine-select").first().click();
      await expect(page.locator("#machines-page")).toBeVisible();
    });

    test("switching from the panel menu to session actions does not restore stale focus", async ({ page }) => {
      await login(page);
      const choice = page.getByRole("button", { name: "Choose session panel", exact: true });
      if (!touch) {
        await choice.click();
        await page.getByRole("menuitem", { name: "Files", exact: true }).click();
      }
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

test("native attention stays visible in the session list without an inbox", async ({ page, request }) => {
  await login(page);
  await page.locator("#message").fill("Keep this draft.");
  await control(request, "session", { id: DOCS, patch: { activity: "waiting_input" } });
  await expect(page.getByRole("tab", { name: "Notifications" })).toHaveCount(0);
  const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  await expect(docs.locator(".session-indicator")).toHaveAttribute("data-state", "attention");
  await docs.click();
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Documentation build");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("Keep this draft.");
});

for (const width of [390, 320]) {
  test(`shared drawer and settings work without page overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await login(page);
    await expect(page.locator("#session-panel")).toBeHidden();
    await page.locator("#conversation-nav-toggle").click();
    await expect(page.locator("#session-panel")).toBeVisible();
    await expect(page.locator("#workspace-pages")).toHaveAttribute("inert", "");
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await expect(page.locator("#workspace-pages")).not.toHaveAttribute("inert");
    await page.locator("#conversation-nav-toggle").click();
    await page.locator("#machines-tab").click();
    await page.locator(".machine-select").first().click();
    await expect(page.locator("#machines-page")).toBeVisible();
    await page.locator("#sidebar-trigger").click();
    await page.locator("#workspace-menu-toggle").click();
    await expect(page.locator("#settings-page")).toBeInViewport({ ratio: 1 });
    await page.locator("#theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator(".session-card[aria-pressed=true]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.locator("#machines-page")).toBeVisible();
    await page.locator("#sidebar-trigger").click();
    await expect(page.locator("#workspace-tabs")).toBeVisible();
    await expect(page.locator(".project-group")).toHaveCount(3);
  });
}
