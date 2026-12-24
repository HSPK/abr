import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, MACHINE_HOSTNAME, OTHER_MACHINE, OTHER_MACHINE_HOSTNAME } from "./fixtures.mjs";
import { chooseSessionFilter, expectDisclosure, expectMenuSpacing, openSidebar, sidebarColors } from "./panels.mjs";

async function annotate(request, id, tags, revision = 0) {
  const response = await request.put(`/api/sessions/${encodeURIComponent(id)}/annotations`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { name: "", tags, revision },
  });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft while filtering");
  await openSidebar(page);
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect(response.ok()).toBe(true);
  await annotate(request, PAYMENTS, ["release", "work"]);
  await annotate(request, DOCS, ["docs", "work"]);
});
for (const width of [1440, 390]) test.describe(`issue sidebar at ${width}px`, () => {
  test.use({ viewport: { width, height: 850 }, isMobile: width < 820, hasTouch: width < 820 });
  test("reopening remembers the sidebar mode without carrying over the search", async ({ page, context }, info) => {
    await login(page);
    for (const mode of ["Issues", "Sessions"]) {
      const activate = locator => width < 820 ? locator.tap() : locator.click();
      const toggle = page.locator("#filter-toggle");
      await activate(toggle);
      await activate(page.locator("#registry-options").getByRole("button", { name: mode, exact: true }));
      await activate(toggle);
      await page.locator("#session-search").fill("tab-only search");
      await page.goto("about:blank");
      await page.close();
      page = await context.newPage();
      await page.goto("/");
      await expect(page.locator("#events")).toContainText("Retry strategy");
      await openSidebar(page);
      await expect(page.locator("#sessions-tab")).toHaveText(mode === "Issues" ? "Issues" : "Projects");
      await expect(page.locator("#session-search")).toHaveValue("");
      await page.screenshot({ path: info.outputPath(`reopened-${mode}.png`), animations: "disabled", fullPage: true });
    }
  });

  test("switches views without losing the conversation, filters and opens exact issues", async ({ page, request }, info) => {
    const headers = { authorization: `Bearer ${TEST_TOKEN}` };
    const target = { machineId: MACHINE, cwd: "/workspace/services/payments-api" };
    const data = await (await request.get(`/api/project?${new URLSearchParams(target)}`, { headers })).json();
    const issues = ["First task", "Urgent task", "Finished task"].map((title, i) => ({
      id: i + 1, title, status: i === 2 ? "Done" : "Todo", priority: i === 1 ? "High" : "None",
      description: "", labels: ["UI"], sessionIds: i === 1 ? [PAYMENTS] : [], relations: [], activity: [],
    }));
    data.plan = { nextIssue: 4, issues, milestones: [], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await login(page);
    const toggle = page.locator("#filter-toggle"), popup = page.locator("#registry-options");
    const search = page.locator("#session-search"), rows = page.locator("#sidebar-issues [data-issue-key]");
    await search.fill("Payments");
    await chooseSessionFilter(page, "tag", "release");
    await popup.getByRole("button", { name: "Issues", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(toggle).toHaveAttribute("data-active", "false");
    await expect(rows).toHaveText(["Urgent task", "First task"]);
    await expect(rows.first().locator(".session-indicator")).toBeVisible();
    await popup.getByLabel("Find a filter").fill("pri");
    const priority = popup.locator("#sidebar-issue-priority");
    await expect(popup.locator("#sidebar-issue-status")).toHaveCount(0);
    await popup.getByLabel("Find a filter").fill("");
    await expect(popup.locator("#sidebar-issue-status")).toBeVisible();
    await expectMenuSpacing(popup.locator(".filter-fields .context-item"));
    const density = element => ({ height: element.getBoundingClientRect().height, size: parseFloat(getComputedStyle(element).fontSize) });
    const issue = await rows.first().evaluate(density);
    const category = await priority.evaluate(density);
    expect(category.height).toBe(issue.height);
    expect(category.size).toBeLessThanOrEqual(issue.size);
    if (width > 820) {
      await priority.hover();
      expect(await priority.getAttribute("aria-expanded")).toBe("true");
    } else await priority.tap();
    const menu = popup.locator(".filter-choices");
    await expect(menu).toBeVisible();
    expect(await menu.getByRole("option").first().evaluate(density)).toEqual(category);
    if (width > 820) {
      expect((await menu.boundingBox()).x).toBeGreaterThan((await priority.boundingBox()).width);
      const high = await menu.getByRole("option", { name: "High" }).boundingBox();
      await page.mouse.move(high.x + high.width / 2, high.y + high.height / 2, { steps: 16 });
      await expect(priority).toHaveAttribute("aria-expanded", "true");
    }
    await page.screenshot({ path: info.outputPath("issue-priority.png"), animations: "disabled", fullPage: true });
    await expectMenuSpacing(menu.getByRole("option"));
    await menu.getByRole("combobox").fill("hig");
    await menu.getByRole("option", { name: "High" }).click();
    await expect(rows).toHaveText(["Urgent task"]);
    await toggle.click();
    await search.fill("PAYMENTS-2");
    await expect(rows).toHaveCount(1);
    await expect(page.locator("#message")).toHaveValue("Keep this draft while filtering");
    await page.reload();
    await openSidebar(page);
    await expect(search).toHaveValue("PAYMENTS-2");
    await expect(rows).toHaveText(["Urgent task"]);
    await expect(toggle).toHaveAttribute("data-active", "true");
    await toggle.click();
    await popup.getByRole("button", { name: "Sessions", exact: true }).click();
    await expect(search).toHaveValue("Payments");
    await expect(page.locator("#tag-filter")).toHaveAttribute("data-value", "release");
    await popup.getByRole("button", { name: "Issues", exact: true }).click();
    await popup.getByLabel("Find a filter").fill("priority");
    await popup.locator("#reset-filters").click();
    await expect(popup.locator("#sidebar-issue-status")).toBeFocused();
    await expect(rows).toHaveCount(2);
    await toggle.click();
    await rows.first().click();
    await expect(page).toHaveURL(/\/i\/2$/);
    await openSidebar(page);
    await expect(rows.first()).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: info.outputPath("issue-sidebar.png"), animations: "disabled", fullPage: true });
    await rows.last().click();
    await expect(page).toHaveURL(/\/i\/1$/);
    expect(errors).toEqual([]);
  });
  test("compact issue hierarchy keeps parents, progress and search context without moving row highlights", async ({ page, request }, info) => {
    const headers = { authorization: `Bearer ${TEST_TOKEN}` };
    const target = { machineId: MACHINE, cwd: "/workspace/services/payments-api" };
    const data = await (await request.get(`/api/project?${new URLSearchParams(target)}`, { headers })).json();
    const base = { status: "Todo", priority: "None", description: "", labels: [], sessionIds: [], relations: [], activity: [] };
    const issues = [
      { ...base, id: 1, title: "Improve checkout", priority: "Medium" },
      { ...base, id: 2, title: "Review mobile layout", parentId: 1, status: "In progress", priority: "Urgent", sessionIds: [PAYMENTS] },
      { ...base, id: 3, title: "Update copy", parentId: 1 },
      { ...base, id: 4, title: "Test refunds", priority: "High" },
      { ...base, id: 5, title: "Review labels", parentId: 1, status: "Done" },
      { ...base, id: 6, title: "Old draft", parentId: 1, status: "Canceled" },
      { ...base, id: 7, title: "Publish notes" },
    ];
    data.plan = { nextIssue: 8, issues, milestones: [], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const docs = await (await request.get(`/api/project?${new URLSearchParams({ machineId: MACHINE, cwd: "/workspace/docs" })}`, { headers })).json();
    docs.plan = { ...data.plan, issues: [{ ...base, id: 1, title: "Document shortcuts", sessionIds: [DOCS] }] };
    expect((await request.put("/api/project", { headers, data: docs })).ok()).toBe(true);
    await login(page);
    await page.locator("#filter-toggle").click();
    await page.locator("#registry-options").getByRole("button", { name: "Issues", exact: true }).click();
    await page.locator("#filter-toggle").click();
    const list = page.locator("#sidebar-issues");
    const group = list.locator(".project-group").filter({ hasText: "payments-api" });
    const rows = group.locator("[data-issue-key]");
    const fold = group.locator(".project-toggle");
    const toggle = group.locator(".sidebar-issue-fold");
    const search = page.locator("#session-search");
    const activate = button => width < 820 ? button.tap() : button.click();
    await expect(fold.locator(".project-mark")).toBeVisible();
    await expect(fold).toHaveText("");
    await expect(rows).toHaveText(["Test refunds", "Improve checkout", "Publish notes"]);
    await expect(toggle).toHaveText("");
    await expect(toggle).toHaveAttribute("aria-description", "1 of 3 completed");
    await expect(toggle.locator("svg")).toBeVisible();
    const docsDot = list.locator('[data-issue-key="DOCS-1"] .session-indicator');
    await expect(docsDot).toHaveCount(0);
    const parentStatus = group.getByRole("button", { name: "Status of Improve checkout" });
    const childStatus = group.getByRole("button", { name: "Status of Review mobile layout" });
    await expect(parentStatus.locator('.issue-symbol[data-status="Todo"]')).toBeVisible();
    await expectDisclosure(toggle, group.locator(".issue-branch").first(), true);
    await expect(rows).toHaveText(["Test refunds", "Improve checkout", "Review mobile layout", "Update copy", "Publish notes"]);
    const childDot = rows.nth(2).locator(".session-indicator");
    await expect(childDot).toHaveAttribute("data-state", "working");
    const updateSession = async (id, patch) => {
      expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id, patch } })).ok()).toBe(true);
    };
    await updateSession(PAYMENTS, { activity: "waiting" });
    await updateSession(DOCS, { activity: "idle", lastResponse: { id: "docs-reply", completed: true } });
    await expect(childDot).toHaveAttribute("data-state", "waiting");
    await expect(childDot).toHaveAccessibleName("Waiting");
    await expect(docsDot).toHaveAttribute("data-state", "unread");
    await expect(docsDot).toHaveAccessibleName("Completed (unread)");
    await expect(rows.nth(2).locator(".inventory-action-space")).toHaveCount(0);
    await expect(childStatus.locator('.issue-symbol[data-status="In progress"]')).toBeVisible();
    await expect(group.locator(".issue-symbol")).toHaveCount(5);
    const geometry = () => group.evaluate(el => {
      const start = el.closest("#session-panel").getBoundingClientRect().left;
      return [".project-heading", '[data-issue-key="PAYMENTS-1"]', '[data-issue-key="PAYMENTS-2"]'].map(selector => {
        const row = el.querySelector(selector);
        const { x, width } = row.getBoundingClientRect();
        const icon = row.closest(".inventory-row-shell").querySelector(".project-mark, .issue-symbol").getBoundingClientRect();
        const title = row.querySelector(".project-name, .inventory-title").getBoundingClientRect();
        return { x: x - start, width, indent: icon.x - start, gap: title.x - icon.right };
      });
    });
    const before = await geometry();
    expect(before.map(row => row.indent)).toEqual([12, 22, 32]);
    expect(before.map(row => row.gap)).toEqual([6, 6, 6]);
    for (const control of [fold, toggle]) {
      const gap = await control.evaluate(el => {
        const title = el.parentElement.querySelector(".project-name, .inventory-title");
        return el.querySelector(".icon-caret").getBoundingClientRect().left - title.getBoundingClientRect().right;
      });
      expect(gap).toBeCloseTo(4, 0);
    }
    expect(before.every(row => row.width === before[0].width && row.x === before[0].x)).toBe(true);
    if (width > 820) {
      const name = group.locator(".project-name");
      const projectCaret = fold.locator(".icon-caret");
      const { text: highlighted, muted } = await sidebarColors(page);
      await expect(name).toHaveCSS("color", muted);
      const restingOpacity = await projectCaret.evaluate(el => getComputedStyle(el).opacity);
      expect(Number(restingOpacity)).toBeLessThan(1);
      await name.hover();
      await expect(group.locator(".project-heading")).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(name).toHaveCSS("color", highlighted);
      await expect(projectCaret).toHaveCSS("opacity", restingOpacity);
      for (const target of [fold.locator(".project-mark"), projectCaret]) {
        await target.hover();
        await expect(projectCaret).toHaveCSS("opacity", "1");
        await expect(name).toHaveCSS("color", highlighted);
      }
      const caret = toggle.locator(".icon-caret");
      const parent = rows.nth(1);
      await toggle.hover();
      await expect(caret).toHaveCSS("opacity", "1");
      await expect(parent.locator(".inventory-title")).toHaveCSS("color", highlighted);
      for (const index of [0, 1, 2]) {
        const row = rows.nth(index);
        const idle = await row.evaluate(el => getComputedStyle(el).color);
        await row.locator(".inventory-title").hover();
        await expect(row).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(row).not.toHaveCSS("color", idle);
        await expect(caret).toHaveCSS("opacity", restingOpacity);
        await expect(group.locator("[title]")).toHaveCount(0);
      }
      expect(await geometry()).toEqual(before);
    }
    await page.screenshot({ path: info.outputPath("compact-issue-tree.png"), animations: "disabled" });
    const sessionUrl = page.url();
    await activate(parentStatus.locator(".issue-symbol"));
    const menu = page.getByRole("listbox", { name: "Status of Improve checkout" });
    await expect(menu).toBeVisible();
    await page.screenshot({ path: info.outputPath("sidebar-issue-status.png"), animations: "disabled", fullPage: true });
    const held = Promise.withResolvers(), writes = [];
    await page.route("**/api/project", async route => {
      writes.push(route.request().postDataJSON());
      if (writes.length === 2) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
      await held.promise;
      await route.continue();
    }, { times: 2 });
    try {
      await activate(menu.getByRole("option", { name: "In review" }));
      await expect(parentStatus).toHaveAttribute("data-value", "In review");
      await expect(parentStatus).toBeEnabled();
      await expect(childStatus).toBeEnabled();
      await activate(childStatus);
      const childMenu = page.getByRole("listbox", { name: "Status of Review mobile layout" });
      await activate(childMenu.getByRole("option", { name: "Todo", exact: true }));
      await expect(childStatus).toHaveAttribute("data-value", "Todo");
      await expect(childStatus).toBeEnabled();
      await activate(childStatus);
      await activate(childMenu.getByRole("option", { name: "Backlog", exact: true }));
      await expect(childStatus).toHaveAttribute("data-value", "Backlog");
      await expect(page.locator("#toast")).toBeHidden();
      await page.screenshot({ path: info.outputPath("pending-issue-status.png"), animations: "disabled", fullPage: true });
      expect(writes).toHaveLength(1);
    } finally { held.resolve(); }
    await expect(childStatus).toHaveAttribute("data-value", "In progress");
    await expect(childStatus).toBeEnabled();
    await expect(page.locator("#toast")).toContainText("server could not complete");
    expect(writes[1].revision).toBe(writes[0].revision + 1);
    await expect(parentStatus).toHaveAttribute("data-value", "In review");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page).toHaveURL(sessionUrl);
    await expect(page.locator("#message")).toHaveValue("Keep this draft while filtering");
    expect(await geometry()).toEqual(before);
    const saved = await (await request.get(`/api/project?${new URLSearchParams(target)}`, { headers })).json();
    expect(saved.plan.issues[0]).toMatchObject({ status: "In review", activity: [{ text: "Changed status from Todo to In review" }] });
    await activate(toggle);
    await search.fill("mobile layout");
    await expect(rows).toHaveText(["Improve checkout", "Review mobile layout"]);
    await expect(toggle).toHaveCount(0);
    if (width > 820) {
      await fold.hover();
      await expect(fold.locator(".icon-caret")).not.toHaveCSS("opacity", "1");
    }
    await search.fill("");
    await expect(rows).toHaveCount(3);
    await toggle.press("Enter");
    await activate(rows.nth(2));
    await expect(page).toHaveURL(/\/i\/2$/);
    await openSidebar(page);
    await expect(rows.nth(2)).toHaveAttribute("aria-pressed", "true");
    await expect.poll(geometry).toEqual(before);
    if (width > 820) {
      const headerStatus = page.locator("#project-issue-header").getByRole("button", { name: "Status of Review mobile layout" });
      for (const status of [headerStatus, childStatus, parentStatus]) {
        await status.hover();
        const circle = await status.evaluate(button => {
          const paint = getComputedStyle(button, "::before");
          return { width: paint.width, height: paint.height, color: paint.backgroundColor };
        });
        expect([circle.width, circle.height]).toEqual(["22px", "22px"]);
        expect(circle.color).not.toBe("rgba(0, 0, 0, 0)");
        await expect(status).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        expect((await status.boundingBox()).width).toBeGreaterThan(22);
      }
      await expect(rows.nth(1)).not.toHaveCSS("background-color", await parentStatus.evaluate(el => getComputedStyle(el, "::before").backgroundColor));
      await page.screenshot({ path: info.outputPath("issue-status-hover.png"), fullPage: true, animations: "disabled" });
    }
    await page.reload();
    await openSidebar(page);
    await expect(rows.nth(2)).toHaveAttribute("aria-pressed", "true");
    await expect(parentStatus).toHaveAttribute("data-value", "In review");
    await activate(childStatus);
    await activate(page.getByRole("option", { name: "Done", exact: true }));
    await expect(childStatus).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-description", "2 of 3 completed");
    await expect(page).toHaveURL(/\/i\/2$/);
    await expect(page.locator("#issue-detail #issue-status")).toHaveAttribute("data-value", "Done");
    await activate(fold);
    await expect(rows.first()).toBeHidden();
    await search.fill("PAYMENTS-3");
    await expect(rows).toHaveText(["Improve checkout", "Update copy"]);
    await expect(rows.last()).toBeVisible();
    await search.fill("");
    await expect(rows.first()).toBeHidden();
  });
  test("pasting table cells into an issue title keeps the description table and saves clean text", async ({ page, context, request }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await login(page);
    const activate = locator => width < 820 ? locator.tap() : locator.click();
    await activate(page.locator("#filter-toggle"));
    await activate(page.locator("#registry-options").getByRole("button", { name: "Issues", exact: true }));
    await activate(page.locator("#session-add"));
    const dialog = page.locator("#message-issue-dialog");
    const title = dialog.getByLabel("Issue title");
    const body = dialog.getByLabel("Issue description");
    const paste = async (field, text) => {
      await page.evaluate(value => navigator.clipboard.writeText(value), text);
      await field.press("Control+v");
    };
    await paste(title, "ModelRequestTimeoutError\t25\tModelConnectionError\n调研一下");
    const expected = "ModelRequestTimeoutError 25 ModelConnectionError 调研一下";
    await expect(title).toHaveValue(expected);
    await activate(body);
    await paste(body, "| Error | Count |\n| --- | --- |\n| `ModelConnectionError` | 11 |");
    await expect(body.locator("table code")).toHaveText("ModelConnectionError");
    await paste(dialog.getByLabel("Issue labels"), "API\t错误");
    await activate(title);
    await page.screenshot({ path: info.outputPath("pasted-issue.png"), fullPage: true });
    await activate(dialog.getByRole("button", { name: "Create issue" }));
    await expect(dialog).toBeHidden();
    const url = `/api/project?${new URLSearchParams({ machineId: MACHINE, cwd: "/workspace/services/payments-api" })}`;
    const read = async () => (await (await request.get(url, { headers: { authorization: `Bearer ${TEST_TOKEN}` } })).json()).plan?.issues[0];
    await expect.poll(read).toMatchObject({ title: expected, labels: ["API 错误"], description: expect.stringContaining("`ModelConnectionError`") });
    await expect(page).toHaveURL(/\/i\/1$/);
    const edit = page.locator("#issue-detail #issue-title");
    await edit.press("Control+Home");
    await paste(edit, "API\t");
    await page.keyboard.insertText("错误 ");
    await edit.press("Enter");
    await expect.poll(read).toMatchObject({ title: `API 错误 ${expected}` });
  });

  test("sidebar compose opens the confirmed issue without waiting for refresh and preserves the session draft", async ({ page, request }, info) => {
    await login(page);
    const add = page.locator("#session-add"), popup = page.locator("#registry-options");
    await expect(add).toHaveAccessibleName("New session");
    await page.locator("#filter-toggle").click();
    await popup.getByRole("button", { name: "Issues", exact: true }).click();
    await expect(add).toHaveAccessibleName("New issue");
    if (await page.locator("#filter-toggle").getAttribute("aria-expanded") === "true") await page.locator("#filter-toggle").click();
    await page.locator("#session-search").fill("Concurrent");
    await add.click();
    const dialog = page.locator("#message-issue-dialog");
    await expect(dialog.getByLabel("Issue title")).toBeFocused();
    await expect(dialog.locator("#issue-project")).toContainText("payments-api");
    await expect(dialog.getByLabel("Link session")).toBeEnabled();
    await dialog.getByLabel("Issue title").fill("From sidebar");
    const headers = { authorization: `Bearer ${TEST_TOKEN}` };
    const url = `/api/project?${new URLSearchParams({ machineId: MACHINE, cwd: "/workspace/services/payments-api" })}`;
    const data = await (await request.get(url, { headers })).json();
    const other = { id: 1, title: "Concurrent issue", status: "Todo", priority: "High", description: "",
      labels: [], sessionIds: [], relations: [], activity: [] };
    const issues = Array.from({ length: 100 }, (_, index) => ({ ...other, id: index + 1 }));
    data.plan = { nextIssue: 101, issues, milestones: [], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const held = Promise.withResolvers();
    let writes = 0;
    await page.route("**/api/project**", async route => {
      if (route.request().method() === "PUT") writes++;
      else if (writes === 2) await held.promise;
      await route.continue();
    });
    try {
      await dialog.getByRole("button", { name: "Create issue" }).click();
      await expect(page).toHaveURL(/\/i\/101$/);
      await expect(page.locator("#issue-detail #issue-title")).toHaveValue("From sidebar");
      await expect(page.locator("#message")).toHaveValue("Keep this draft while filtering");
      await page.screenshot({ path: info.outputPath("created-issue.png"), fullPage: true, animations: "disabled" });
      await openSidebar(page);
      const row = page.locator('#sidebar-issues [data-issue-key="PAYMENTS-101"]');
      await expect(row).toHaveText("From sidebar");
      await expect(row).toHaveAttribute("aria-pressed", "true");
      await expect(row).toBeInViewport();
      await expect(row.locator(".session-indicator")).toHaveCount(0);
      await expect(page.getByText(/project changed elsewhere/i)).toHaveCount(0);
      expect(writes).toBe(2);
      expect((await (await request.get(url, { headers })).json()).plan.issues).toMatchObject([...issues, { title: "From sidebar", sessionIds: [] }]);
    } finally { held.resolve(); }
    await add.click();
    await expect(dialog.getByLabel("Issue title")).toBeFocused();
    await expect(dialog.getByLabel("Issue title")).toHaveValue("");
    await page.keyboard.press("Escape");
    await page.locator("#filter-toggle").click();
    await popup.getByRole("button", { name: "Sessions", exact: true }).click();
    await expect(add).toHaveAccessibleName("New session");
    expect((await (await request.post(`${CONTROL_URL}/commands`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } })).json()).commands).toEqual([]);
  });
  test("sidebar new issue uses the current parent and milestone without leaking across projects", async ({ page, request }, info) => {
    const headers = { authorization: `Bearer ${TEST_TOKEN}` };
    const projectUrl = `/api/project?${new URLSearchParams({ machineId: MACHINE, cwd: "/workspace/services/payments-api" })}`;
    const data = await (await request.get(projectUrl, { headers })).json();
    const release = { id: crypto.randomUUID(), title: "Release" };
    const followUp = { id: crypto.randomUUID(), title: "Follow-up" };
    const parent = { id: 1, title: "Checkout", milestoneId: release.id, status: "Todo", priority: "None", description: "",
      labels: [], sessionIds: [], relations: [], activity: [] };
    const child = { ...parent, id: 2, parentId: 1, title: "Smoke test", milestoneId: followUp.id };
    data.plan = { nextIssue: 3, issues: [parent, child], milestones: [release, followUp], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);

    await login(page);
    const filter = page.locator("#filter-toggle");
    const filters = page.locator("#registry-options");
    await filter.click();
    await filters.getByRole("button", { name: "Issues", exact: true }).click();
    if (await filter.getAttribute("aria-expanded") === "true") await filter.click();
    await expect(filters).toBeHidden();
    const rows = page.locator("#sidebar-issues");
    const add = page.locator("#session-add");
    const dialog = page.locator("#message-issue-dialog");
    const parentField = dialog.getByRole("button", { name: "Parent issue", exact: true });
    const milestone = dialog.getByRole("button", { name: "Issue milestone", exact: true });
    const close = dialog.getByRole("button", { name: "Close New issue" });
    const activate = locator => width < 820 ? locator.tap() : locator.click();
    const open = async () => { await openSidebar(page); await activate(add); };
    await activate(rows.getByRole("button", { name: "payments-api", exact: true }));
    await activate(page.getByRole("button", { name: "View issues for Release", exact: true }));
    await open();
    await expect(parentField).toHaveText("Parent issue");
    await expect(milestone).toHaveText("Release");
    await activate(close);
    await expect(dialog).toHaveCount(0);

    await openSidebar(page);
    await activate(rows.getByRole("button", { name: "Checkout", exact: true }));
    await open();
    await expect(parentField).toHaveText("Checkout");
    await expect(milestone).toHaveText("Release");
    await page.screenshot({ fullPage: true, path: info.outputPath("contextual-new-issue.png"), animations: "disabled" });
    await activate(close);
    await expect(dialog).toHaveCount(0);

    await openSidebar(page);
    await activate(rows.getByRole("button", { name: "Expand sub-issues of Checkout" }));
    await activate(rows.getByRole("button", { name: "Smoke test", exact: true }));
    await open();
    await expect(parentField).toHaveText("Smoke test");
    await expect(milestone).toHaveText("Follow-up");
    await dialog.getByLabel("Issue title").fill("Second smoke test");
    await activate(dialog.getByRole("button", { name: "Create issue", exact: true }));
    await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).plan.issues.at(-1)).toMatchObject({
      title: "Second smoke test", parentId: 2,
    });

    await expect(page).toHaveURL(/\/i\/3$/);
    await expect(page.locator("#issue-detail #issue-title")).toHaveValue("Second smoke test");
    await openSidebar(page);
    await expect(rows.getByRole("button", { name: "Second smoke test", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.locator("#session-search").fill("Second smoke");
    await expect(rows.locator("[data-issue-key]")).toHaveText(["Checkout", "Smoke test", "Second smoke test"]);
    await page.locator("#session-search").fill("");
    await open();
    await expect(parentField).toHaveText("Second smoke test");
    await activate(dialog.getByRole("button", { name: "Issue project" }));
    await activate(dialog.getByRole("option", { name: /^docs$/i }));
    await expect(parentField).toHaveText("Parent issue");
    await expect(milestone).toHaveText("Milestone");
  });
  test("maximized issue navigation follows the assigned session, never sends and falls back to detail", async ({ page, request }, info) => {
    const headers = { authorization: `Bearer ${TEST_TOKEN}` };
    const target = { machineId: MACHINE, cwd: "/workspace/services/payments-api" };
    expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id: DOCS, patch: { cwd: target.cwd } } })).ok()).toBe(true);
    const data = await (await request.get(`/api/project?${new URLSearchParams(target)}`, { headers })).json();
    const issues = [[PAYMENTS], [DOCS], [], [DOCS]].map((sessionIds, i) => ({
      id: i + 1, title: `Task ${i + 1}`, status: "Todo", priority: "None",
      description: "", labels: [], sessionIds, relations: [], activity: [],
    }));
    data.plan = { nextIssue: 5, issues, milestones: [], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    await login(page);
    await page.locator("#filter-toggle").click();
    await page.locator("#registry-options").getByRole("button", { name: "Issues", exact: true }).click();
    await page.locator("#filter-toggle").click();
    const open = async id => {
      await openSidebar(page);
      await page.locator(`[data-issue-key="PAYMENTS-${id}"]`).click();
    };
    await open(1);
    await expect(page.locator("#issue-browser .issue-row")).toHaveCount(0);
    await page.getByRole("button", { name: "Open session Payments API" }).click();
    await page.getByLabel("Maximize session window").click();
    await open(2);
    await expect(page.locator("#sessions-page").getByLabel("Restore session window")).toBeVisible();
    await expect(page.locator("#events")).toContainText("Documentation build");
    await expect(page.locator("#issue-detail")).toHaveCount(0);
    await expect(page.locator("#message")).toHaveValue("");
    await page.locator("#message").fill("Second draft");
    await open(1);
    await expect(page.locator("#message")).toHaveValue("Keep this draft while filtering");
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await open(2);
    await expect(page.locator("#message")).toHaveValue("Second draft");
    await open(4);
    await expect(page.locator(".issue-session-crumb")).toHaveAttribute("data-number", "4");
    await expect(page.locator(".issue-session-crumb")).toHaveText("Task 4");
    await expect(page.locator("#message")).toHaveValue("Second draft");
    if (width === 1440) {
      await page.locator("#sidebar-issues").evaluate(list => {
        for (const id of [1, 2, 1, 4]) list.querySelector(`[data-issue-key="PAYMENTS-${id}"]`).click();
      });
      await expect(page.locator(".issue-session-crumb")).toHaveAttribute("data-number", "4");
      await expect(page.locator("#events")).toContainText("Documentation build");
      await expect(page.locator("#message")).toHaveValue("Second draft");
      const url = `/api/project?${new URLSearchParams(target)}`;
      const updated = await (await request.get(url, { headers })).json();
      updated.plan.issues[3].title = "Renamed during chat";
      const reads = [];
      page.on("request", req => {
        if (req.method() === "GET" && req.url().endsWith(url)) reads.push(req.url());
      });
      expect((await request.put("/api/project", { headers, data: updated })).ok()).toBe(true);
      await expect(page.locator('[data-issue-key="PAYMENTS-4"]')).toHaveText("Renamed during chat");
      await expect(page.locator(".issue-session-crumb")).toHaveText("Renamed during chat");
      expect(reads).toHaveLength(1);
      await expect(page.locator("#message")).toHaveValue("Second draft");
    }
    const url = `/api/project?${new URLSearchParams(target)}`;
    const nested = await (await request.get(url, { headers })).json();
    nested.plan.issues[3].parentId = 3;
    expect((await request.put("/api/project", { headers, data: nested })).ok()).toBe(true);
    const chatHeader = page.locator("#session-issue-header");
    await expect(chatHeader.locator(".issue-parent-crumb .project-crumb")).toHaveText("Task 3");
    await expect(chatHeader.locator(".issue-symbol")).toHaveCount(2);
    if (width === 390) {
      const trail = page.locator(".session-project-trail");
      await expect(trail).toHaveCSS("scrollbar-width", "none");
      expect(await trail.locator(".project-crumb > span:last-child").evaluateAll(labels =>
        labels.every(el => el.scrollWidth <= el.clientWidth))).toBe(true);
    }
    for (const title of await chatHeader.locator(".project-crumb").all()) {
      expect((await title.boundingBox()).width).toBeGreaterThan(40);
    }
    await expect(page.locator("#issue-detail")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("maximized-sub-issue.png"), animations: "disabled", fullPage: true });
    await page.getByLabel("Restore session window").click();
    await expect(page.locator("#issue-title")).toHaveValue(width === 1440 ? "Renamed during chat" : "Task 4");
    await page.getByLabel("Maximize session window").click();
    await chatHeader.getByRole("button", { name: "Task 3", exact: true }).click();
    await expect(page.locator("#sessions-page")).toBeHidden();
    await expect(page.locator("#issue-title")).toHaveValue("Task 3");
    await page.locator("#project-issue-dialog-title button").click();
    await expect(page.locator("#issue-browser .issue-row")).toHaveCount(4);
    await expect(page.locator('[data-issue-id="3"] .issue-open')).toBeFocused();
    expect((await (await request.post(`${CONTROL_URL}/commands`, { headers })).json()).commands).toEqual([]);
  });
  test("maximized issue windows restore their own panel and the session file workspace", async ({ page, request }, info) => {
    const headers = { authorization: `Bearer ${TEST_TOKEN}` };
    const { root } = await (await request.post(`/api/machines/${MACHINE}/workspace`, { headers, data: { operation: "info" } })).json();
    for (const id of [PAYMENTS, DOCS]) {
      expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id, patch: { cwd: root } } })).ok()).toBe(true);
    }
    const data = await (await request.get(`/api/project?${new URLSearchParams({ machineId: MACHINE, cwd: root })}`, { headers })).json();
    const issues = [PAYMENTS, DOCS, PAYMENTS].map((id, i) => ({
      id: i + 1, title: `Task ${i + 1}`, status: "Todo", priority: "None",
      description: "", labels: [], sessionIds: [id], relations: [], activity: [],
    }));
    data.plan = { nextIssue: 4, issues, milestones: [], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    await login(page);
    const activate = locator => width === 390 ? locator.tap() : locator.click();
    const open = async id => {
      await openSidebar(page);
      await activate(page.locator(`#sidebar-issues [data-issue-key$="-${id}"]`));
      await expect(page).toHaveURL(new RegExp(`/i/${id}$`));
    };
    const choose = async name => {
      await activate(page.getByRole("button", { name: "Choose session panel" }));
      await activate(page.getByRole("menuitem", { name, exact: true }));
    };
    await activate(page.locator("#filter-toggle"));
    await activate(page.locator("#registry-options").getByRole("button", { name: "Issues", exact: true }));
    await activate(page.locator("#filter-toggle"));
    await open(1);
    await activate(page.getByRole("button", { name: "Open session Payments API" }));
    await activate(page.getByLabel("Maximize session window"));
    await choose("Files");
    const panel = page.locator("#session-tools-panel");
    await activate(panel.getByRole("treeitem", { name: "src", exact: true }));
    await activate(panel.getByRole("treeitem", { name: "note.txt", exact: true }));
    const source = panel.getByRole("textbox", { name: "File source" });
    await expect(source).toContainText("Nested file preview");
    if (width === 1440) {
      await panel.getByRole("group", { name: "Session panel header" }).press("ArrowLeft");
      await page.getByRole("separator", { name: "Resize session tools" }).press("ArrowRight");
    }
    const panelWidth = (await panel.boundingBox()).width;
    await open(2);
    await expect(panel).toBeHidden();
    await choose("Plan");
    await open(1);
    await expect(source).toContainText("Nested file preview");
    if (width === 1440) await expect(page.locator(".operation-grid")).toHaveAttribute("data-panel-side", "left");
    expect((await panel.boundingBox()).width).toBe(panelWidth);
    await page.screenshot({ path: info.outputPath("restored-issue-files.png"), animations: "disabled", fullPage: true });
    await open(3);
    await expect(panel).toBeHidden();
    await open(1);
    await expect(source).toContainText("Nested file preview");
    await page.reload();
    await expect(source).toContainText("Nested file preview");
    if (width === 390) await choose("Messages");
    else await activate(panel.getByLabel("Close session tools"));
    await open(2);
    await expect(panel).toHaveAccessibleName("Plan");
    await open(1);
    await expect(panel).toBeHidden();
    await expect(page.locator("#message")).toHaveValue("Keep this draft while filtering");
  });
  test("issue sidebar keeps its reading position and reflects project edits while a session is selected", async ({ page, request }) => {
    const headers = { authorization: `Bearer ${TEST_TOKEN}` };
    const target = { machineId: MACHINE, cwd: "/workspace/services/payments-api" };
    const url = `/api/project?${new URLSearchParams(target)}`;
    const data = await (await request.get(url, { headers })).json();
    const issues = Array.from({ length: 60 }, (_, i) => ({
      id: i + 1, title: `Task ${i + 1}`, status: "Todo", priority: "None",
      description: "", labels: [], sessionIds: [], relations: [], activity: [],
    }));
    data.plan = { nextIssue: 61, issues, milestones: [], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    await login(page);
    const toggle = page.locator("#filter-toggle"), popup = page.locator("#registry-options");
    const scroller = page.locator(".registry-scroll:has(> #sidebar-issues)");
    await toggle.click();
    await popup.getByRole("button", { name: "Issues", exact: true }).click();
    await toggle.click();
    await expect(scroller.locator("[data-issue-key]")).toHaveCount(60);
    await scroller.evaluate(el => { el.scrollTop = 510; });
    await toggle.click();
    await popup.getByRole("button", { name: "Sessions", exact: true }).click();
    await popup.getByRole("button", { name: "Issues", exact: true }).click();
    await toggle.click();
    await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBe(510);
    const retained = await scroller.locator('[data-issue-key="PAYMENTS-31"]').elementHandle();
    await retained.evaluate(el => el.focus({ preventScroll: true }));
    const updated = await (await request.get(url, { headers })).json();
    updated.plan.issues[30].title = "Changed externally";
    expect((await request.put("/api/project", { headers, data: updated })).ok()).toBe(true);
    await expect(scroller.getByText("Changed externally")).toBeVisible();
    expect(await retained.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await scroller.evaluate(el => el.scrollTop)).toBe(510);
    await page.reload();
    await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBe(510);
  });
});

test("sidebar status joins a pending issue edit without overwriting its title", async ({ page, request }) => {
  const headers = { authorization: `Bearer ${TEST_TOKEN}` };
  const url = `/api/project?${new URLSearchParams({ machineId: MACHINE, cwd: "/workspace/services/payments-api" })}`;
  const data = await (await request.get(url, { headers })).json();
  const issue = { id: 1, title: "Checkout", status: "Todo", priority: "None", description: "",
    labels: [], sessionIds: [], relations: [], activity: [] };
  data.plan = { nextIssue: 3, issues: [issue, { ...issue, id: 2, title: "Refunds" }], milestones: [], resources: [], updates: [] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  await login(page);
  await page.locator("#filter-toggle").click();
  await page.locator("#registry-options").getByRole("button", { name: "Issues", exact: true }).click();
  await page.locator("#filter-toggle").click();
  const sidebar = page.locator("#sidebar-issues");
  await sidebar.getByRole("button", { name: "Checkout", exact: true }).click();
  const held = Promise.withResolvers(), writes = [];
  await page.route("**/api/project", async route => {
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) await held.promise;
    await route.continue();
  });
  try {
    await page.locator("#issue-title").fill("Updated checkout");
    await page.locator("#issue-title").press("Enter");
    await expect.poll(() => writes.length).toBe(1);
    const status = sidebar.getByRole("button", { name: "Status of Checkout" });
    await status.press("Enter");
    await expect(page.getByRole("listbox", { name: "Status of Checkout" })).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.locator("#issue-detail #issue-status")).toHaveAttribute("data-value", "In progress");
    await expect(page.locator("#project-issue-header .issue-symbol")).toHaveAttribute("data-status", "In progress");
    await expect(status).toHaveAttribute("data-value", "In progress");
    await expect(status).toBeEnabled();
    await expect(sidebar.getByRole("button", { name: "Status of Refunds" })).toBeEnabled();
    expect(writes).toHaveLength(1);
  } finally { held.resolve(); }
  await expect(sidebar.getByRole("button", { name: "Status of Updated checkout" })).toHaveAttribute("data-value", "In progress");
  await expect.poll(async () => (await (await request.get(url, { headers })).json()).plan.issues[0]).toMatchObject({
    title: "Updated checkout", status: "In progress",
  });
  expect(writes[1].revision).toBe(writes[0].revision + 1);
  const delayed = Promise.withResolvers();
  const header = page.locator("#project-issue-header .quick-issue-status button");
  const detail = page.locator("#issue-detail #issue-status");
  const updated = sidebar.getByRole("button", { name: "Status of Updated checkout" });
  await page.route("**/api/project", async route => { await delayed.promise; await route.continue(); }, { times: 1 });
  try {
    await header.click();
    await page.getByRole("option", { name: "In review" }).click();
    await expect(updated).toHaveAttribute("data-value", "In review");
    await expect(detail).toHaveAttribute("data-value", "In review");
    await detail.click();
    await page.getByRole("listbox", { name: "Issue status" }).getByRole("option", { name: "Todo", exact: true }).click();
    await expect(updated).toHaveAttribute("data-value", "Todo");
    await expect(header).toHaveAttribute("data-value", "Todo");
  } finally { delayed.resolve(); }
  await expect.poll(async () => (await (await request.get(url, { headers })).json()).plan.issues[0].status).toBe("Todo");
  await expect(page.locator("#toast")).toBeHidden();
  const reject = Promise.withResolvers();
  await page.route("**/api/project", async route => {
    await reject.promise;
    await route.fulfill({ status: 503, json: { error: "Unavailable" } });
  }, { times: 1 });
  const title = page.locator("#issue-title");
  await title.fill("");
  try {
    await detail.click();
    await page.getByRole("listbox", { name: "Issue status" }).getByRole("option", { name: "In progress" }).click();
    for (const button of [updated, detail, header]) {
      await expect(button).toHaveAttribute("data-value", "In progress");
      await expect(button).toBeEnabled();
    }
    await expect(page.locator("#toast")).toBeHidden();
  } finally { reject.resolve(); }
  await expect(page.locator("#toast")).toContainText("server could not complete");
  for (const button of [updated, detail, header]) await expect(button).toHaveAttribute("data-value", "Todo");
  await expect(title).toHaveValue("");
});

for (const width of [1440, 390, 320]) {
  test.describe(`styled session dropdowns at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width < 820, hasTouch: width < 820 });
    test("nested machine and tag menus retain filters, keyboard behavior and refresh state", async ({ page }, info) => {
      await login(page);
      if (width < 820) await page.locator("#filter-toggle").tap();
      else await page.locator("#filter-toggle").click();
      const parent = page.getByRole("dialog", { name: "Session filters", exact: true });
      if (width < 820) await expect(parent.getByLabel("Find a filter")).not.toBeFocused();
      await expect(page.locator("select#machine-filter, select#tag-filter")).toHaveCount(0);
      if (width < 820) {
        const sidebar = await page.locator("#session-panel").boundingBox();
        const popup = await parent.boundingBox();
        expect(popup.x - sidebar.x).toBeCloseTo(sidebar.x + sidebar.width - popup.x - popup.width, 0);
      }
      const fields = parent.locator('[aria-haspopup="listbox"]');
      await expectMenuSpacing(fields);
      const rows = await fields.evaluateAll(buttons => buttons.map(button => {
        const rect = button.getBoundingClientRect();
        return { y: rect.y, height: rect.height, clipped: button.scrollWidth > button.clientWidth };
      }));
      expect(rows).toHaveLength(5);
      for (const [index, row] of rows.entries()) {
        expect(row.clipped).toBe(false);
        expect(row.height).toBe(rows[0].height);
        if (index) expect(row.y).toBeGreaterThanOrEqual(rows[index - 1].y + row.height);
      }
      await expect(parent.locator("#reset-filters")).toBeHidden();
      await page.screenshot({ path: info.outputPath("session-filter-rows.png"), animations: "disabled" });
      if (width > 820) {
        await page.locator("#machine-filter").hover();
        expect(await page.locator("#machine-filter").getAttribute("aria-expanded")).toBe("true");
      } else await page.locator("#machine-filter").tap();
      const machineList = page.getByRole("listbox", { name: "Filter by machine" });
      await expect(machineList).toBeVisible();
      await expect(machineList.locator(`[data-value="${MACHINE}"]`)).toHaveText(MACHINE_HOSTNAME);
      await expect(machineList.locator(`[data-value="${OTHER_MACHINE}"]`)).toHaveText(OTHER_MACHINE_HOSTNAME);
      const menu = parent.locator(".filter-choices");
      if (width < 820) await expect(menu.getByRole("combobox")).not.toBeFocused();
      const bounds = await menu.boundingBox();
      const panel = await parent.boundingBox();
      if (width > 820) expect(bounds.x).toBeCloseTo(panel.x + panel.width, 0);
      else expect(bounds.width).toBeCloseTo(panel.width, 0);
      await expectMenuSpacing(machineList.getByRole("option"));
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      await expect(menu).toHaveCSS("border-radius", "8px");
      await page.screenshot({ path: info.outputPath("machine-dropdown.png"), animations: "disabled" });
      await machineList.locator(`[data-value="${MACHINE}"]`).click();
      await expect(parent).toBeVisible();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", MACHINE);
      await expect(page.locator("#machine-filter")).toHaveAccessibleDescription(MACHINE_HOSTNAME);
      await expect(page.locator("#machine-scope-label")).toHaveText(MACHINE_HOSTNAME);
      await expect(page.locator(".session-card")).toHaveCount(2);
      await chooseSessionFilter(page, "tag", "work");
      await expect(parent).toBeVisible();
      await page.locator("#tag-filter").click();
      const tags = page.getByRole("listbox", { name: "Filter by tag" });
      await expect(tags.getByRole("option", { name: "work", exact: true })).toHaveAttribute("aria-selected", "true");
      const tagBounds = await menu.boundingBox();
      expect(tagBounds.x).toBeGreaterThanOrEqual(0);
      expect(tagBounds.x + tagBounds.width).toBeLessThanOrEqual(width);
      if (width === 1440) await page.emulateMedia({ colorScheme: "dark" });
      await page.screenshot({ path: info.outputPath("tag-dropdown.png"), animations: "disabled" });
      await tags.getByRole("option", { name: "work", exact: true }).click();
      await expect(page.locator("#tag-filter")).toHaveAttribute("data-value", "work");
      await chooseSessionFilter(page, "tag", "release");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await page.locator("#machine-filter").press("ArrowDown");
      await expect(machineList).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(machineList).toBeHidden(); await expect(parent).toBeVisible();
      await expect(page.locator("#machine-filter")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(parent).toBeHidden(); await expect(page.locator("#filter-toggle")).toBeFocused();
      await page.reload();
      await expect(page.locator("#app")).toBeVisible();
      await expect(page.locator("#message")).toHaveValue("Keep this draft while filtering");
      if (width < 820 && await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", MACHINE);
      await expect(page.locator("#tag-filter")).toHaveAttribute("data-value", "release");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await page.locator("#filter-toggle").click(); await page.locator("#reset-filters").click();
      await expect(parent.locator("#status-filter")).toBeFocused();
      await expect(page.locator("#machine-filter")).toHaveAttribute("data-value", "all");
      await expect(page.locator("#tag-filter")).toHaveAttribute("data-value", "");
      await expect(page.locator(".session-card")).toHaveCount(3);
      await page.locator("#machine-filter").click();
      await page.locator("#navigation-rail > span").last().click();
      await expect(parent).toBeHidden(); await expect(machineList).toBeHidden();
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
    });
  });
}

test("removed tags clear their filter and remove the custom selector without leaving a floating menu", async ({ page, request }) => {
  await login(page);
  await chooseSessionFilter(page, "tag", "release");
  await page.locator("#tag-filter").click();
  await annotate(request, PAYMENTS, [], 1); await annotate(request, DOCS, [], 1);
  await expect(page.locator("#tag-filter")).toHaveCount(0);
  await expect(page.getByRole("listbox", { name: "Filter by tag" })).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Session filters", exact: true })).toBeVisible();
  await expect(page.locator("#tag-scope")).toBeHidden();
  await expect(page.locator(".session-card")).toHaveCount(3);
});

test("dropdown option clicks do not close an unpinned sidebar preview", async ({ page }) => {
  await login(page); await page.locator("#session-pin").click();
  await expect(page.locator("#app")).toHaveClass(/sidebar-collapsed/);
  await page.locator("#message").hover(); await page.locator("#sidebar-trigger").hover();
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
  await page.locator("#filter-toggle").click(); await page.locator("#tag-filter").click();
  await page.getByRole("option", { name: "work", exact: true }).click();
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
  await expect(page.locator("#tag-filter")).toHaveAttribute("data-value", "work");
  await expect(page.getByRole("dialog", { name: "Session filters", exact: true })).toBeVisible();
});
