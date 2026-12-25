import { test, expect } from "@playwright/test";
import { CONTROL_URL, DOCS, MACHINE, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";
import { expectDisclosure, expectMenuSpacing, openSidebar } from "./panels.mjs";

const cwd = "/workspace/services/payments-api";
const target = { machineId: MACHINE, cwd };
const projectUrl = `/api/project?${new URLSearchParams(target)}`;
const headers = { authorization: `Bearer ${TEST_TOKEN}` };

test.beforeEach(async ({ request }) => {
  expect((await request.post(`${CONTROL_URL}/reset`, { headers, data: {} })).ok()).toBe(true);
});

async function openProjectDirectory(page, directory) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await openSidebar(page);
  const group = page.locator(`#session-list [data-project="${directory}"]`);
  await expect(group.locator(".project-toggle")).toHaveAttribute("aria-expanded", "false");
  await group.locator(".project-open").click();
  return page.locator("#project-page");
}

async function openProject(page) {
  const project = await openProjectDirectory(page, cwd);
  await expect(project.getByLabel("Project name")).toHaveValue("payments-api");
  await expect(project.locator("#project-status")).toBeVisible();
  return project;
}

for (const phone of [false, true]) test.describe(`project context on ${phone ? "phone" : "desktop"}`, () => {
  test.use(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {});
  test("Overview and agent reads use the same live documents", async ({ page, request }, info) => {
    const read = async query => {
      const response = await request.post("/api/project/read", { headers, data: { ...target, query } });
      expect(response.ok()).toBe(true);
      return (await response.json()).result;
    };
    const activate = locator => phone ? locator.tap() : locator.click();
    const project = await openProject(page);
    const doc = { id: crypto.randomUUID(), title: "Routing guide", markdown: "Review **routing**" };
    const data = { ...await (await request.get(projectUrl, { headers })).json(), summary: "Payment services",
      description: "Keep retries **safe**.", documents: [doc] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    await expect(project.getByLabel("Project summary")).toHaveValue(data.summary);
    await expect(project.getByLabel("Project description")).toContainText("Keep retries safe.");
    await expect(project.getByRole("heading", { name: "Shared memory" })).toHaveCount(0);
    const open = project.getByRole("button", { name: doc.title });
    await expect(open).toBeVisible();
    await page.screenshot({ path: info.outputPath("project-context.png"), fullPage: true, animations: "disabled" });
    await activate(open);
    const body = project.getByLabel("Document body");
    await expect(body.locator("strong")).toHaveText("routing");
    await body.fill("Use one router.");
    await activate(project.getByLabel("Close document"));
    await expect(open).toBeVisible();
    const overview = await read({ kind: "overview" });
    expect(overview.project.documents).toEqual([{ id: doc.id, title: doc.title }]);
    expect(overview.project.description).toBe(data.description);
    expect((await read({ kind: "document", id: doc.id })).document.markdown.trim()).toBe("Use one router.");
  });
});

test("clearing a sparse issue filter retains matching rows and restores distant controls", async ({ page, request }) => {
  const data = await (await request.get(projectUrl, { headers })).json();
  const issues = Array.from({ length: 150 }, (_, i) => ({
    id: i + 1, title: `Task ${i + 1}`, status: "Todo", priority: "None",
    description: "", labels: i % 5 === 0 ? ["UI"] : [], sessionIds: [], relations: [], activity: [],
    dueDate: i ? "2028-01-01" : undefined,
  }));
  data.plan = { nextIssue: 151, milestones: [], issues, resources: [], updates: [] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  const rows = project.locator(".issue-row");
  await expect(rows).toHaveCount(150);
  await project.getByRole("button", { name: "Filter issues" }).click();
  await page.locator("#issue-filter-label").click();
  await page.getByRole("option", { name: "UI", exact: true }).click();
  await expect(rows).toHaveCount(30);
  const retained = await rows.nth(1).elementHandle();
  await retained.evaluate(row => {
    window.removedMatch = false;
    const observer = new MutationObserver(records => {
      if (records.some(record => [...record.removedNodes].includes(row))) window.removedMatch = true;
    });
    observer.observe(row.parentElement, { childList: true });
  });
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(rows).toHaveCount(150);
  expect(await rows.nth(5).evaluate((row, match) => row === match && !window.removedMatch, retained)).toBe(true);
  await project.getByRole("button", { name: "Filter issues" }).click();
  await project.getByRole("button", { name: "Display options" }).click();
  await page.locator("#issue-view-ordering").click();
  await page.getByRole("option", { name: "Due date", exact: true }).click();
  await expect(rows.last()).toHaveAttribute("data-issue-id", "1");
  expect(await rows.nth(4).evaluate((row, match) => row === match && !window.removedMatch, retained)).toBe(true);
  await page.locator("#issue-view-ordering").click();
  await page.getByRole("option", { name: "Issue ID", exact: true }).click();
  await page.locator("#issue-view-grouping").click();
  await page.getByRole("option", { name: "Priority", exact: true }).click();
  await expect(project.locator('.issue-group[aria-label="No priority"] .issue-row')).toHaveCount(150);
  expect(await rows.nth(5).evaluate((row, match) => row === match, retained)).toBe(true);
  await project.getByRole("button", { name: "Display options" }).click();
  await rows.last().scrollIntoViewIfNeeded();
  await project.locator("#issue-priority-150").click();
  await page.getByRole("option", { name: "High", exact: true }).click();
  await expect(project.locator('.issue-group[aria-label="High"] #issue-priority-150 [data-priority=High]')).toBeVisible();
  await project.getByRole("button", { name: "Open issue Task 150", exact: true }).click();
  await page.locator("#issue-detail #issue-priority").click();
  await page.getByRole("option", { name: "Low", exact: true }).click();
  await expect(page.locator("#issue-detail #issue-priority")).toHaveText("Low");
  await expect(project.locator('.issue-group[aria-label="High"] [data-issue-id="150"]')).toHaveCount(1);
  await issueAction(page, "Back to issues");
  await expect(project.locator('.issue-group[aria-label="Low"] [data-issue-id="150"] .issue-open')).toBeFocused();
});

for (const width of [1440, 390]) test(`large parent picker scrolls, filters and selects offscreen issues at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 844 });
  const data = await (await request.get(projectUrl, { headers })).json();
  const issues = Array.from({ length: 150 }, (_, i) => ({
    id: i + 1, title: `Task ${i + 1}`, status: "Todo", priority: "None",
    description: "", labels: [], sessionIds: [], relations: [], activity: [],
  }));
  issues[2].title = "A long title that wraps across several lines in the picker";
  data.plan = { nextIssue: 151, milestones: [], issues, resources: [], updates: [] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  await project.locator('.issue-row[data-issue-id="1"] .issue-open').click();
  await page.locator("#issue-parent").click();
  const input = page.getByRole("combobox", { name: "Search parent issues" });
  const list = page.locator(".picker-popup [role=listbox]");
  const options = list.getByRole("option");
  await expect(input).toBeFocused();
  await expect(options.first()).toHaveAttribute("aria-setsize", "149");
  expect(await options.count()).toBeLessThan(30);
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(list.getByRole("option", { name: "Task 150", exact: true })).toBeInViewport();
  await input.fill("missing");
  await expect(page.getByText("No matches", { exact: true })).toBeVisible();
  await input.clear();
  await input.press("End");
  const last = list.locator('[aria-posinset="149"]');
  await expect(last).toBeInViewport();
  await expect(input).toHaveAttribute("aria-activedescendant", await last.getAttribute("id"));
  await input.fill("Task 137");
  await expect(options).toHaveCount(1);
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(project.locator(".issue-parent-line")).toContainText("Task 137");
});

test("Overview only shows the scrollbar while scrolling, even under the pointer", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 480 });
  const project = await openProject(page);
  const pane = project.locator("#project-content");
  const thumbVisible = () => pane.evaluate(el => {
    const color = CSS.supports("selector(::-webkit-scrollbar)")
      ? getComputedStyle(el, "::-webkit-scrollbar-thumb").backgroundColor : getComputedStyle(el).scrollbarColor;
    return !color.startsWith("rgba(0, 0, 0, 0)");
  });
  const width = await pane.evaluate(el => el.clientWidth);
  await pane.hover();
  await expect.poll(thumbVisible).toBe(false);
  await page.mouse.wheel(0, 100);
  await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await expect.poll(thumbVisible).toBe(true);
  await expect.poll(thumbVisible).toBe(false);
  await expect(pane).toHaveJSProperty("clientWidth", width);
});

async function checkLabelSizing(input, activate) {
  const chip = input.locator("..");
  const width = () => chip.evaluate(el => parseFloat(getComputedStyle(el).width));
  const idle = await width();
  const background = await chip.evaluate(el => getComputedStyle(el).backgroundColor);
  await activate(input);
  await expect(input).toBeFocused();
  expect(await width()).toBe(idle);
  await expect(chip).toHaveCSS("background-color", background);
  await input.fill("Release notes");
  const expanded = await width();
  expect(expanded).toBeGreaterThan(idle);
  await input.fill("Release notes for the next deployment".repeat(4));
  expect(await width()).toBeGreaterThanOrEqual(expanded);
  expect(await chip.evaluate(el => el.parentElement.scrollWidth <= el.parentElement.clientWidth)).toBe(true);
  await input.fill("");
  expect(await width()).toBe(idle);
}

async function issueLayout(page, layout) {
  const trigger = page.getByRole("button", { name: "Display options", exact: true });
  await trigger.click();
  const button = page.getByRole("dialog", { name: "Display options" }).getByRole("button", { name: layout, exact: true });
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await trigger.click();
}

async function changeStatus(page, status) {
  await page.locator("#project-status").click();
  await page.getByRole("option", { name: status, exact: true }).click();
  await expect(page.locator("#project-status")).toHaveText(status);
}

async function newDocument(page) {
  await page.getByRole("button", { name: "Add resource" }).click();
  await page.getByRole("menuitem", { name: "Document", exact: true }).click();
}

async function expectEditor(page, dialog) {
  await expect(dialog).toBeVisible();
  const { width, height } = page.viewportSize();
  const box = await dialog.boundingBox();
  expect(box.y).toBe(0);
  expect(box.height).toBe(height);
  expect(box.x + box.width).toBeCloseTo(width, 0);
  if (width <= 820) expect(box.x).toBe(0);
  else expect(box.x).toBeGreaterThan(width / 2);
  expect(await dialog.evaluate(el => [el, el.lastElementChild].every(node => node.scrollWidth <= node.clientWidth))).toBe(true);
}

async function issueAction(page, name) {
  if (name === "Back to issues") return page.locator("#project-issue-dialog-title button").click();
  await page.getByRole("button", { name: "Issue actions", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function expectWorkspaceEditor(page) {
  const dialog = page.locator("#project-issue-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByLabel(/^(Expand|Collapse) editor$/)).toHaveCount(0);
  const project = await page.locator("#project-page").boundingBox();
  const bar = page.locator("#project-page > .project-header");
  await expect(bar.locator("#project-issue-dialog-title")).toBeVisible();
  await expect(bar.getByRole("button", { name: "Issue actions", exact: true })).toBeVisible();
  await expect(bar.locator("#project-issue-dialog-title button")).toHaveAccessibleDescription("Back to issues");
  await expect(bar.locator("#project-issue-dialog-title button")).not.toHaveAttribute("aria-haspopup");
  expect(await bar.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const header = await bar.boundingBox();
  const top = header.y + header.height;
  expect(await dialog.boundingBox()).toEqual({
    x: project.x, y: top, width: project.width, height: project.y + project.height - top,
  });
  await expect(page.locator(".dialog-backdrop")).toBeHidden();
  await expect(page.getByRole("heading", { name: "payments-api" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Issues" })).toBeHidden();
}

for (const colorScheme of ["light", "dark"]) test(`project tab hover leaves the selected pill unchanged in ${colorScheme}`, async ({ page }, info) => {
  await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
  const project = await openProject(page);
  const overview = project.getByRole("tab", { name: "Overview" });
  const activity = project.getByRole("tab", { name: "Activity" });
  const style = chip => chip.evaluate(el => {
    const css = getComputedStyle(el);
    return { background: css.backgroundColor, border: css.borderColor, stroke: css.borderWidth, line: css.borderStyle, shadow: css.boxShadow,
      color: css.color, font: css.font, radius: css.borderRadius, height: css.height, box: el.getBoundingClientRect().toJSON() };
  });
  const surface = ({ box, ...appearance }) => appearance;
  const selected = await style(overview);
  const idle = await style(activity);
  await activity.hover();
  const hovered = await style(activity);
  const brightness = state => state.background.match(/\d+/g).slice(0, 3).reduce((sum, channel) => sum + Number(channel), 0);
  const [darker, lighter] = colorScheme === "dark" ? [idle, selected] : [selected, idle];
  expect(brightness(darker)).toBeLessThan(brightness(hovered));
  expect(brightness(hovered)).toBeLessThan(brightness(lighter));
  expect(idle.color).not.toBe(selected.color);
  expect(hovered.border).not.toBe(idle.border);
  expect(hovered.box).toEqual(idle.box);
  for (const state of [idle, hovered, selected]) {
    expect(state.stroke).toBe("1px");
    expect(state.line).toBe("solid");
    expect(state.border).not.toBe(state.background);
  }
  await page.screenshot({ path: info.outputPath("tab-hover.png") });
  await overview.hover();
  expect(await style(overview)).toEqual(selected);
  const status = project.locator("#project-status");
  expect(surface(await style(status))).toEqual(surface(idle));
  await status.hover();
  expect(surface(await style(status))).toEqual(surface(hovered));
  await status.click();
  await expect(status).toHaveAttribute("aria-expanded", "true");
  expect(surface(await style(status))).toEqual(surface(selected));
  await page.keyboard.press("Escape");
  await project.getByRole("button", { name: "New issue", exact: true }).click();
  const draft = page.getByRole("dialog");
  for (const selector of ["#issue-status", "#issue-priority", ".create-label"]) {
    expect(surface(await style(draft.locator(selector)))).toEqual(surface(idle));
  }
  await page.keyboard.press("Escape");
  await activity.hover();
  await page.mouse.down();
  expect(surface(await style(activity))).toEqual(surface(selected));
  await page.mouse.up();
  await page.mouse.move(0, 0);
  const active = await style(activity);
  await activity.hover();
  expect(await style(activity)).toEqual(active);
  expect(active).toEqual({ ...selected, box: idle.box });
});

for (const width of [1440, 390]) test(`project resource links restore tabs, milestone, issue and document at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  const data = await (await request.get(projectUrl, { headers })).json();
  const release = { id: crypto.randomUUID(), title: "Release" };
  data.plan = { nextIssue: 3, milestones: [release], resources: [], updates: [], issues: [{
    id: 1, title: "Rollout", milestoneId: release.id, status: "Todo", priority: "None",
    description: "", labels: [], sessionIds: [], relations: [], activity: [],
  }, {
    id: 2, title: "Unrelated", status: "Backlog", priority: "None",
    description: "", labels: [], sessionIds: [], relations: [], activity: [],
  }] };
  data.documents = [{ id: crypto.randomUUID(), title: "Checklist", markdown: "Steps" }];
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const project = await openProject(page);
  const base = page.url();
  await project.getByRole("tab", { name: "Activity" }).click();
  await expect(page).toHaveURL(`${base}/a`);
  await project.getByRole("tab", { name: "Issues" }).click();
  await expect(page).toHaveURL(`${base}/i`);
  await page.goBack();
  await expect(project.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await project.getByLabel("Edit milestone Release").click();
  await expect(page).toHaveURL(/\/m\/[\w-]{4}$/);
  const milestone = page.url();
  await page.reload();
  await expect(page.getByLabel("Milestone title")).toHaveValue("Release");
  await page.getByLabel("Close Milestone", { exact: true }).click();
  await project.getByLabel("View issues for Release").click();
  await expect(page).toHaveURL(`${milestone}/i`);
  const rows = project.locator(".issue-row");
  const rollout = project.locator('.issue-row[data-issue-id="1"]');
  await expect(rows).toHaveCount(1);
  const before = await rollout.boundingBox();
  await rollout.locator(".issue-open").click();
  await expect(page).toHaveURL(`${base}/i/1`);
  await expect(page.getByLabel("Issue title")).toHaveValue("Rollout");
  await expect(rows).toHaveCount(1);
  expect(await rollout.boundingBox()).toEqual(before);
  await page.goBack();
  await expect(page).toHaveURL(`${milestone}/i`);
  await expect(project.locator(".issue-toolbar")).not.toContainText("Release");
  await expect(project.getByLabel("Filter by Release")).toHaveAttribute("aria-pressed", "true");
  await page.goForward();
  await expect(page.getByLabel("Issue title")).toHaveValue("Rollout");
  await expect(rows).toHaveCount(1);
  await issueAction(page, "Back to issues");
  await expect(page).toHaveURL(`${milestone}/i`);
  await expect(rows).toHaveCount(1);
  await rollout.locator(".issue-open").click();
  await page.getByLabel("Issue title").fill("");
  page.once("dialog", dialog => dialog.dismiss());
  await page.goBack();
  await expect(page).toHaveURL(`${base}/i/1`);
  await expect(page.getByLabel("Issue title")).toHaveValue("");
  await page.getByLabel("Issue title").fill("Rollout");
  const held = Promise.withResolvers();
  await page.route("**/api/project?*", async route => { await held.promise; await route.continue(); }, { times: 1 });
  await page.reload();
  await expect(project.getByRole("status", { name: "Loading issue" })).toBeVisible();
  await expect(project.locator("#project-issue-dialog-title")).toHaveText("Issue");
  await expect(project.locator(".project-view-bar")).toBeHidden();
  await expect(project.locator("#missing-issue")).toHaveCount(0);
  held.resolve();
  await expect(page.getByLabel("Issue title")).toHaveValue("Rollout");
  // A fresh permalink doesn't mount the covered list until it is opened.
  await expect(rows).toHaveCount(0);
  await issueAction(page, "Back to issues");
  await expect(page).toHaveURL(`${base}/i`);
  await expect(rows).toHaveCount(2);
  await rollout.locator(".issue-open").click();
  await expect(page.getByLabel("Issue title")).toHaveValue("Rollout");
  await project.locator("#project-heading button").click();
  await expect(page).toHaveURL(base);
  await expect(page.locator("#project-issue-dialog")).toBeHidden();
  await expect(project.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
  await project.getByText("Checklist").click();
  await expect(page).toHaveURL(/\/d\/[\w-]{4}$/);
  const doc = page.url();
  await page.goBack();
  await expect(project.locator("#project-document")).toBeHidden();
  await page.goForward();
  await expect(page.getByLabel("Document title")).toHaveValue("Checklist");
  await page.reload();
  await expect(page.getByLabel("Document title")).toHaveValue("Checklist");
  await page.getByLabel("Document title").fill("Renamed");
  await page.goBack();
  await expect(project.getByRole("button", { name: "Renamed" })).toBeVisible();
  await page.goto(doc);
  await expect(page.getByLabel("Document title")).toHaveValue("Renamed");
});

for (const width of [1440, 390]) test(`returning from a session or another project resumes project navigation at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 720 });
  const data = await (await request.get(projectUrl, { headers })).json();
  const milestone = { id: crypto.randomUUID(), title: "Release" };
  const issues = Array.from({ length: 32 }, (_, i) => ({
    id: i + 1, title: `Work ${i}`, status: i ? "Todo" : "Backlog", priority: "None", milestoneId: milestone.id,
    description: "", labels: [], sessionIds: [], relations: [], activity: [],
  }));
  issues[16].parentId = issues[15].id;
  data.plan = { nextIssue: 33, milestones: [milestone], issues, resources: [], updates: [] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const project = await openProject(page);
  const group = page.locator(`#session-list [data-project="${cwd}"]`);
  const breadcrumb = header => header.evaluate(el => {
    const icon = el.querySelector(".project-emblem").getBoundingClientRect();
    const name = el.querySelector(".project-crumb > span:last-child").getBoundingClientRect();
    const arrow = el.querySelector(".icon-forward").getBoundingClientRect();
    const title = el.querySelector(".session-panel-title, .issue-crumb").getBoundingClientRect();
    return { icon: icon.x, name: name.x, before: arrow.x - name.right, after: title.x - arrow.right };
  });
  async function visitSession(viaCrumb = false) {
    await openSidebar(page);
    const toggle = group.locator(".project-toggle");
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
    await group.locator(`[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toContainText("Retry strategy");
    if (viaCrumb) {
      const heading = page.locator(".conversation-heading");
      const crumb = heading.getByRole("button", { name: "payments-api", exact: true });
      await expect(crumb.locator(".icon-cube")).toBeVisible();
      await expect(heading.getByRole("heading", { name: "Payments API", exact: true })).toBeVisible();
      const position = await breadcrumb(heading);
      await crumb.click();
      await expect(project.locator("#project-issue-dialog-title")).toBeVisible();
      expect(await breadcrumb(project.locator(".project-header"))).toEqual(position);
      return;
    }
    await openSidebar(page);
    await group.locator(".project-open").click();
  }
  await project.getByRole("tab", { name: "Activity" }).click();
  await visitSession();
  await expect(project.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await project.locator("#project-heading button").click();
  await project.getByLabel("View issues for Release").click();
  const list = page.url();
  const filter = project.getByRole("button", { name: "Filter issues" });
  await filter.click();
  await page.locator("#issue-filter-status").click();
  await page.getByRole("option", { name: "Todo", exact: true }).click();
  await filter.click();
  const rowToggle = project.getByRole("button", { name: "Sub-issues of Work 15", exact: true });
  await expectDisclosure(rowToggle, project.locator(".issue-branch").first(), false);
  await expect(project.locator(".issue-row")).toHaveCount(30);
  const pane = project.locator(width > 720 ? ".issue-browser" : "#project-content");
  await pane.evaluate(el => { el.scrollTop = 240; });
  await expect(pane).toHaveJSProperty("scrollTop", 240);
  await visitSession();
  await expect(page).toHaveURL(list);
  await expect(rowToggle).toHaveAttribute("aria-expanded", "false");
  await expect(project.locator(".issue-row")).toHaveCount(30);
  await expect(pane).toHaveJSProperty("scrollTop", 240);
  await project.getByLabel("Open issue Work 15", { exact: true }).click();
  const detailToggle = project.locator("#issue-detail .sub-issue-toggle");
  await expect(detailToggle).toHaveAttribute("aria-expanded", "true");
  await detailToggle.click();
  await visitSession(true);
  await expect(project.getByLabel("Issue title")).toHaveValue("Work 15");
  await expect(detailToggle).toHaveAttribute("aria-expanded", "false");
  await openSidebar(page);
  const docs = page.locator('#session-list [data-project="/workspace/docs"] .project-open');
  await docs.click();
  await expect(project.getByLabel("Project name")).toHaveValue("docs");
  await project.getByRole("tab", { name: "Activity" }).click();
  await openSidebar(page);
  await group.locator(".project-open").click();
  await expect(project.getByLabel("Issue title")).toHaveValue("Work 15");
  await expect(detailToggle).toHaveAttribute("aria-expanded", "false");
  await issueAction(page, "Back to issues");
  await expect(page).toHaveURL(list);
  await expect(rowToggle).toHaveAttribute("aria-expanded", "false");
  await rowToggle.click();
  await expect(project.locator(".issue-row")).toHaveCount(31);
  const todo = project.getByRole("button", { name: "Toggle Todo issues" });
  await expectDisclosure(todo, project.locator('.issue-group[data-status="Todo"] .issue-list'), false);
  await visitSession();
  await expect(todo).toHaveAttribute("aria-expanded", "false");
  await expect(project.locator(".issue-row")).toHaveCount(0);
  await todo.click();
  await expect(rowToggle).toHaveAttribute("aria-expanded", "true");
  await openSidebar(page);
  await docs.click();
  await expect(project.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
});

test("issue split resizes both panes, survives board and panel toggles and resets", async ({ page }) => {
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  const grip = project.getByRole("separator", { name: "Resize project insights" });
  const toggle = project.getByRole("button", { name: "Project insights", exact: true });
  const widths = () => project.locator(".issue-browser, .issue-insights").evaluateAll(panes => panes.map(p => p.clientWidth));
  await expect(grip).toBeVisible();
  const divider = () => grip.evaluate(el => ["::before", "::after"].map(pseudo => getComputedStyle(el, pseudo).content));
  expect(await divider()).toEqual(["none", "none"]);
  const [right, left] = await widths();
  const box = await grip.boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  expect(await divider()).toEqual(['""', "none"]);
  await page.mouse.down();
  await page.mouse.move(x - 88, y, { steps: 5 });
  await page.mouse.up();
  expect(await widths()).toEqual([right + 88, left - 88]);
  await page.mouse.move(0, 0);
  expect(await divider()).toEqual(["none", "none"]);
  await grip.press("ArrowRight");
  await issueLayout(page, "Board");
  await project.getByRole("tab", { name: "Overview" }).click();
  await expect(grip).toHaveAttribute("aria-valuenow", String(right + 78));
  await project.getByRole("tab", { name: "Issues" }).click();
  const frame = project.locator(".project-insights-frame");
  await frame.evaluate(el => {
    el.addEventListener("transitionrun", event => {
      if (event.target === el && event.propertyName === "margin-right") el.dataset.motion = el.inert ? "closing" : "opening";
    });
  });
  await toggle.click();
  await expect(grip).toBeHidden();
  await expect(frame).toHaveAttribute("data-motion", "closing");
  await expect(frame).toBeHidden();
  expect((await widths())[1]).toBeGreaterThan(left);
  await toggle.click();
  await expect(frame).toHaveAttribute("data-motion", "opening");
  await expect.poll(widths).toEqual([right + 78, left - 78]);
  await grip.press("End");
  expect((await widths())[1]).toBeGreaterThanOrEqual(320);
  await grip.dblclick();
  expect(await widths()).toEqual([right, left]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await toggle.click();
  expect(await frame.evaluate(el => el.getAnimations().length)).toBe(0);
  await expect(frame).toBeHidden();
});

test("issue list and board scroll independently of the project insights panel", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 650 });
  const data = await (await request.get(projectUrl, { headers })).json();
  const milestones = Array.from({ length: 18 }, (_, i) => ({ id: crypto.randomUUID(), title: `Milestone ${i}` }));
  const issues = Array.from({ length: 36 }, (_, i) => ({
    id: i + 1, title: `Work item ${i}`, status: "Todo", priority: "None", milestoneId: milestones[i % milestones.length].id,
    description: "", labels: [], sessionIds: [], relations: [], activity: [],
  }));
  data.plan = { nextIssue: issues.length + 1, milestones, issues, resources: [], updates: [] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  const left = project.locator(".issue-browser");
  const right = project.locator(".issue-insights");
  for (const pane of [left, right]) await expect(pane).toHaveCSS("overscroll-behavior-y", "none");
  await expect(right).toHaveCSS("scrollbar-width", "none");
  const position = pane => pane.evaluate(el => el.scrollTop);
  const scroll = async pane => {
    const before = await position(pane);
    await pane.hover({ position: { x: 60, y: 120 } });
    await page.mouse.wheel(0, 260);
    await expect.poll(() => position(pane)).toBeGreaterThan(before);
  };
  await scroll(left);
  expect(await position(right)).toBe(0);
  const listTop = await position(left);
  await scroll(right);
  expect(await position(left)).toBe(listTop);
  const insightsTop = await position(right);
  for (const name of ["Activity", "Overview", "Issues"]) {
    await project.getByRole("tab", { name }).click();
    expect(await position(right)).toBe(insightsTop);
  }
  await issueLayout(page, "Board");
  await scroll(left);
  expect(await position(right)).toBe(insightsTop);
  expect(await position(project.locator(".project-scroll"))).toBe(0);

  // Dragging into the lower edge scrolls only the milestone pane. A failed save restores the order.
  await right.evaluate(el => { el.scrollTop = 0; });
  const boardTop = await position(left);
  const first = await right.getByLabel("Filter by Milestone 0", { exact: true }).boundingBox();
  const bounds = await right.boundingBox();
  await page.mouse.move(first.x + 30, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(first.x + 30, bounds.y + bounds.height - 4, { steps: 6 });
  const titles = right.locator(".milestone-list .inventory-title");
  await expect(titles.last()).toHaveText("Milestone 0");
  expect(await position(right)).toBeGreaterThan(0);
  expect(await position(left)).toBe(boardTop);
  await page.route("**/api/project", route => route.fulfill({ status: 503, json: { code: "storage_unavailable" } }), { times: 1 });
  await page.mouse.up();
  await expect(page.locator("#toast")).toContainText("storage");
  await expect(titles.first()).toHaveText("Milestone 0");
});

test.describe("issues from messages on touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("creating an issue from a message copies the text without assigning the source session", async ({ page, request }, info) => {
    const project = await openProject(page);
    await project.locator(".session-card").tap();
    const content = page.locator(".event.assistant .markdown p").first();
    await content.tap();
    await content.tap();
    await page.getByRole("menuitem", { name: "Create issue", exact: true }).tap();
    const dialog = page.locator("#message-issue-dialog");
    await expect(dialog.getByLabel("Issue description").locator("h2")).toHaveText("Retry strategy");
    await expect(dialog.getByLabel("Link session")).toHaveText("Session");
    await page.screenshot({ path: info.outputPath("unassigned-message.png"), fullPage: true, animations: "disabled" });
    await dialog.getByRole("button", { name: "Create issue", exact: true }).tap();
    const read = async () => (await (await request.get(projectUrl, { headers })).json()).plan?.issues[0];
    await expect.poll(read).toMatchObject({ sessionIds: [], description: expect.stringContaining("Retry strategy") });
    expect((await read()).leadSessionId).toBeUndefined();
  });
});

test("explicitly linking a message issue navigates both ways without losing the composer", async ({ page, request }, info) => {
  const project = await openProject(page);
  await project.locator(".session-card").click();
  const composer = page.locator("#message");
  await composer.fill("Preserve this draft");
  await page.locator(".event.assistant .markdown p").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Create issue", exact: true }).click();
  const dialog = page.locator("#message-issue-dialog");
  await expect(dialog.getByLabel("Issue title")).toBeFocused();
  await expect(dialog.getByLabel("Issue description").locator("h2")).toHaveText("Retry strategy");
  const cell = dialog.getByLabel("Issue description").getByRole("cell", { name: "Preserved" });
  await cell.click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" exactly");
  await dialog.getByLabel("Issue title").fill("Check retries");
  const session = dialog.getByLabel("Link session");
  await expect(session).toHaveText("Session");
  await session.click();
  await dialog.getByRole("option", { name: "Payments API", exact: true }).click();
  await expect(session).toHaveText("Payments API");
  const create = dialog.getByRole("button", { name: "Create issue", exact: true });
  await expect(create).toBeEnabled();
  const bounds = await create.boundingBox();
  const idle = await create.evaluate(el => {
    const { borderRadius, backgroundColor } = getComputedStyle(el);
    return { borderRadius, backgroundColor };
  });
  expect(parseFloat(idle.borderRadius)).toBeGreaterThanOrEqual(bounds.height / 2);
  await create.hover();
  await expect(create).toHaveCSS("border-radius", idle.borderRadius);
  await expect(create).not.toHaveCSS("background-color", idle.backgroundColor);
  expect(await create.boundingBox()).toEqual(bounds);
  await page.screenshot({ path: info.outputPath("from-message.png"), animations: "disabled" });
  const read = async () => (await request.get(projectUrl, { headers })).json();
  expect((await read()).plan).toBeUndefined();
  const held = Promise.withResolvers();
  await page.route("**/api/project", async route => { await held.promise; await route.continue(); }, { times: 1 });
  try {
    await create.click();
    await expect(dialog).toBeHidden();
    await expect(composer).toBeEditable();
  } finally { held.resolve(); }
  await expect.poll(read).toMatchObject({ plan: { issues: [{ title: "Check retries", sessionIds: [PAYMENTS], leadSessionId: PAYMENTS }] } });
  await expect(page).toHaveURL(/\/i\/1$/);
  const issue = page.locator("#project-issue-dialog");
  await expect(issue.getByLabel("Issue title")).toHaveValue("Check retries");
  await expect(issue.locator(".issue-description h2")).toHaveText("Retry strategy");
  await expect(issue.getByRole("cell", { name: "Preserved exactly" })).toBeVisible();
  const linked = issue.getByRole("button", { name: "Open session Payments API" });
  await linked.getByText("Payments API").hover();
  await expect(linked).not.toHaveAttribute("title");
  await expect(linked.getByText("Payments API")).not.toHaveAttribute("title");
  await linked.click();
  await expect(composer).toHaveValue("Preserve this draft");
  await page.locator("#session-actions-toggle").click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await page.locator("#inspector-dialog").getByRole("button", { name: "PAYMENTS-1 Check retries" }).click();
  await expect(issue.getByLabel("Issue title")).toHaveValue("Check retries");
  expect((await (await request.post(`${CONTROL_URL}/commands`, { headers })).json()).commands).toEqual([]);
});

test("creating an issue returns to the list before confirmation and restores a rejected draft", async ({ page, request }, info) => {
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  const add = project.getByRole("button", { name: "New issue", exact: true });
  const dialog = page.getByRole("dialog", { name: "New issue" });
  const row = project.getByRole("button", { name: "Open issue Release checklist" });
  const title = dialog.getByLabel("Issue title");
  await add.click();
  await title.fill("Release checklist");
  await dialog.getByLabel("Issue description").pressSequentially("Keep **this**");
  await dialog.getByLabel("Issue labels").fill("release");
  const rejected = Promise.withResolvers();
  await page.route("**/api/project", async route => {
    await rejected.promise;
    await route.fulfill({ status: 503, json: { error: "Unavailable" } });
  }, { times: 1 });
  try {
    await dialog.getByRole("button", { name: "Create issue" }).click();
    await expect(dialog).toBeHidden();
    await expect(row).toBeVisible();
    await page.screenshot({ path: info.outputPath("pending-issue.png"), animations: "disabled" });
  } finally { rejected.resolve(); }
  await expect(title).toHaveValue("Release checklist");
  await expect(dialog.getByLabel("Issue description").locator("strong")).toHaveText("this");
  await expect(dialog.getByLabel("Issue labels")).toHaveValue("release");
  await expect(row).toHaveCount(0);
  const held = Promise.withResolvers();
  await page.route("**/api/project", async route => { await held.promise; await route.continue(); }, { times: 1 });
  try {
    await title.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(row).toBeVisible();
    await add.click();
    await title.fill("Next issue");
  } finally { held.resolve(); }
  await expect(dialog.getByRole("button", { name: "Create issue" })).toBeEnabled();
  await expect(title).toHaveValue("Next issue");
  expect((await (await request.get(projectUrl, { headers })).json()).plan.issues).toMatchObject([{ title: "Release checklist" }]);
});

test("issue composer can change project, link a session and create more without copying the body", async ({ page, request }, info) => {
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  await project.getByLabel("New issue").click();
  const dialog = page.locator("#project-issue-dialog");
  const title = dialog.getByLabel("Issue title");
  const body = dialog.getByLabel("Issue description");
  await title.fill("Docs release");
  await body.pressSequentially("**Review**");
  await expect(body.locator("strong")).toHaveText("Review");
  await dialog.getByLabel("Expand editor").click();
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 460 });
  await expect(dialog).toHaveCSS("transform", "none");
  await expectEditor(page, dialog);
  await page.setViewportSize(desktop);
  const picker = dialog.locator("#issue-project");
  await picker.hover();
  await expect(picker).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await picker.click();
  const search = dialog.getByRole("combobox", { name: "Search projects" });
  await expect(search).toBeFocused();
  await expect(dialog.locator(".picker-group")).toHaveCount(2);
  await expect(dialog.getByRole("option", { name: "payments-api", exact: true })).toHaveAttribute("title", cwd);
  await page.screenshot({ path: info.outputPath("project-picker.png"), animations: "disabled" });
  await search.fill("workspace/docs");
  await expect(dialog.getByRole("option")).toHaveCount(1);
  const held = Promise.withResolvers();
  await page.route("**/api/project?*docs", async route => { await held.promise; await route.continue(); }, { times: 1 });
  await page.getByRole("option", { name: /^docs/i }).click();
  const more = dialog.getByLabel("More properties");
  await expect(more).toBeDisabled();
  const before = await more.boundingBox();
  held.resolve();
  await expect(more).toBeEnabled();
  expect(await more.boundingBox()).toEqual(before);
  await dialog.locator("#issue-session").click();
  await dialog.getByRole("combobox", { name: "Search sessions" }).fill("Doc");
  const docs = page.locator(`[role=option][data-value="${DOCS}"]`);
  await expect(docs).toHaveText("Documentation build");
  await expect(docs.locator(".session-indicator")).toHaveAttribute("data-state", "idle");
  await docs.click();
  await dialog.getByLabel("Issue labels").fill("release, docs");
  const repeat = dialog.getByRole("switch", { name: "Create more" });
  await repeat.check();
  await dialog.getByRole("button", { name: "Create issue" }).click();
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("");
  await expect(body).toHaveText("");
  await expect(dialog.getByLabel("Link session")).toHaveText("Session");
  await title.fill("Docs follow-up");
  await repeat.uncheck();
  await dialog.getByRole("button", { name: "Create issue" }).click();
  await expect(page.locator("#issue-detail #issue-title")).toHaveValue("Docs follow-up");
  expect((await (await request.get(projectUrl, { headers })).json()).plan).toBeUndefined();
  const other = `/api/project?${new URLSearchParams({ machineId: MACHINE, cwd: "/workspace/docs" })}`;
  await expect.poll(async () => (await (await request.get(other, { headers })).json()).plan.issues).toMatchObject([
    { title: "Docs release", description: "**Review**", sessionIds: [DOCS], labels: ["release", "docs"] },
    { title: "Docs follow-up", description: "", sessionIds: [], labels: ["release", "docs"] },
  ]);
});

test("issue Markdown places pasted images at the caret, preserves legacy images and undoes removal", async ({ page, request }, info) => {
  const read = async () => (await request.get(projectUrl, { headers })).json();
  const data = await read();
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.getContext("2d").fillRect(0, 0, 960, 150);
    return canvas.toDataURL().split(",")[1];
  });
  const issue = {
    id: 1, title: "Diagram", description: "## Results\n\nBeforeAfter", status: "Todo", priority: "None",
    images: [{ name: "old.png", mimeType: "image/png", data: png }], labels: [], sessionIds: [], relations: [], activity: [],
  };
  // One new paste must still save when other issues already contain a large set of screenshots.
  const screenshot = { ...issue.images[0], data: Buffer.concat([Buffer.from(png, "base64"), Buffer.alloc(90 * 1024)]).toString("base64") };
  const previous = { ...issue, id: 2, title: "Screenshots", images: Array(8).fill(screenshot) };
  data.plan = { nextIssue: 3, milestones: [], issues: [issue, previous], resources: [], updates: [] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  await project.getByRole("button", { name: "Open issue Diagram" }).click();
  const dialog = page.locator("#project-issue-dialog");
  const body = dialog.getByLabel("Issue description");
  const images = body.locator("img[src]");
  await expect(images).toHaveAttribute("alt", "old.png");
  await body.locator("p").first().click();
  await body.press("Home");
  for (let i = 0; i < 6; i++) await body.press("ArrowRight");
  await body.evaluate((el, png) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], "new.png", { type: "image/png" }));
    clipboardData.setData("text/plain", "Do not duplicate the clipboard text");
    // Some clipboards expose the image only through items.
    Object.defineProperty(clipboardData, "files", { value: new DataTransfer().files });
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, png);
  await expect(images).toHaveCount(2);
  await expect(images.first()).toHaveAttribute("alt", "new.png");
  await expect(body).toBeFocused();
  await expect(body.getByRole("button", { name: "Remove image 1" }).locator("..").locator("img")).toHaveAttribute("alt", "new.png");
  expect(await body.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expectWorkspaceEditor(page);
  await expect(body).toBeFocused();
  await body.press("Control+z");
  await expect(images).toHaveCount(1);
  await body.press("Control+Shift+z");
  await expect(images).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("issue-markdown-images.png"), animations: "disabled" });
  await expect.poll(async () => (await read()).plan.issues[0].images.length).toBe(2);
  const saved = (await read()).plan.issues[0];
  expect(saved.description).toBe("## Results\n\nBefore![new.png](abr-image:1)After\n\n![old.png](abr-image:2)");
  expect(saved.images.map(image => image.name)).toEqual(["new.png", "old.png"]);
  await body.locator("h2").click();
  await body.press("End");
  await body.pressSequentially(" today");
  await expect(body.locator("h2")).toHaveText("Results today");
  await expect.poll(async () => (await read()).plan.issues[0].description).toContain("Results today");
  await body.press("Control+z");
  await expect(body.locator("h2")).toHaveText("Results");
  await images.first().hover();
  await body.getByRole("button", { name: "Remove image 1" }).click();
  await expect(images).toHaveCount(1);
  await body.press("Control+z");
  await expect(images).toHaveCount(2);
  await body.press("Control+Shift+z");
  await expect.poll(async () => (await read()).plan.issues[0].images.length).toBe(1);
  const after = (await read()).plan.issues[0];
  expect(after.description).toBe("## Results\n\nBeforeAfter\n\n![old.png](abr-image:1)");
  expect(after.images).toEqual(issue.images);
  expect(after.activity).toEqual(issue.activity);
  const drop = await body.locator("p").first().boundingBox();
  await body.evaluate((el, { png, drop }) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], "drop.png", { type: "image/png" }));
    el.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true, clientX: drop.x + 1, clientY: drop.y + 5 }));
  }, { png, drop });
  await expect(body.locator("p").first().locator("img[src]")).toHaveAttribute("alt", "drop.png");
  await body.press("Control+z");
  await expect(images).toHaveCount(1);
  await page.reload();
  await expect(images).toHaveAttribute("alt", "old.png");
  expect((await read()).plan.issues[1].images).toEqual(previous.images);
});

test("issue property highlights hug their values without moving adjacent controls", async ({ page, request }, info) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  const data = await (await request.get(projectUrl, { headers })).json();
  const milestone = { id: crypto.randomUUID(), title: "开发第一版" };
  data.plan = { nextIssue: 2, milestones: [milestone], resources: [], updates: [], issues: [{
    id: 1, title: "Build", description: "", status: "In progress", priority: "None", milestoneId: milestone.id,
    labels: [], sessionIds: [], relations: [], activity: [],
  }] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  await project.getByRole("button", { name: "Open issue Build" }).click();
  const properties = project.locator(".issue-properties");
  const priority = properties.locator("#issue-priority");
  await expect(priority).toHaveText("Set priority");
  const before = await priority.boundingBox();
  const column = await properties.boundingBox();
  expect(before.width).toBeLessThan(column.width / 2);
  const idle = await priority.evaluate(el => getComputedStyle(el).backgroundColor);
  await priority.hover();
  await expect(priority).not.toHaveCSS("background-color", idle);
  const hover = await priority.evaluate(el => getComputedStyle(el).backgroundColor);
  expect(await priority.boundingBox()).toEqual(before);
  await page.screenshot({ path: info.outputPath("property-hover.png"), animations: "disabled" });
  await page.mouse.move(column.x + column.width - 5, before.y + before.height / 2);
  await expect(priority).toHaveCSS("background-color", idle);
  const status = properties.locator("#issue-status");
  const bounds = await status.boundingBox();
  const fill = await status.evaluate(el => getComputedStyle(el).backgroundColor);
  await priority.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(status).toBeFocused();
  await expect(status).toHaveCSS("outline-style", "none");
  await expect(status).not.toHaveCSS("background-color", fill);
  expect(await status.boundingBox()).toEqual(bounds);
  await status.press("Enter");
  const review = page.getByRole("option", { name: "In review" });
  await review.hover();
  await expect(review).toHaveAttribute("data-highlighted", "");
  await expectMenuSpacing(page.getByRole("option", { name: /^In (progress|review)$/ }));
  await page.screenshot({ path: info.outputPath("issue-status-hover.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(status).toBeFocused();
  await expect(status).toHaveCSS("outline-style", "none");
  await priority.click();
  const expanded = await priority.evaluate(el => getComputedStyle(el).backgroundColor);
  await page.getByRole("option", { name: "High", exact: true }).click();
  await expect(priority).toHaveText("High");
  expect((await priority.boundingBox()).width).toBeLessThan(before.width);
  const assign = properties.getByRole("button", { name: "Assign session" });
  const start = properties.getByRole("button", { name: "Start session" });
  await expect(start).toHaveText("New");
  await expect(start).toHaveCSS("background-color", idle);
  await start.hover();
  await expect(start).toHaveCSS("background-color", hover);
  await page.mouse.down();
  await expect(start).toHaveCSS("background-color", expanded);
  await page.mouse.move(column.x + column.width - 5, before.y);
  await page.mouse.up();
  expect((await assign.boundingBox()).x).toBe(before.x);
  await expect(assign).toHaveCSS("background-color", idle);
  await assign.hover();
  await expect(assign).toHaveCSS("background-color", hover);
  await assign.click();
  await expect(assign).toHaveAttribute("aria-expanded", "true");
  await expect(assign).toHaveCSS("background-color", expanded);
});

test("issue autosave keeps fields interactive, queues newer edits and retries failed writes", async ({ page, request }) => {
  const read = async () => (await (await request.get(projectUrl, { headers })).json()).plan.issues[0];
  const data = await (await request.get(projectUrl, { headers })).json();
  data.plan = { nextIssue: 2, milestones: [], resources: [], updates: [], issues: [{
    id: 1, title: "Build", description: "", status: "Todo", priority: "None",
    labels: [], sessionIds: [], relations: [], activity: [],
  }] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  await project.getByRole("button", { name: "Open issue Build" }).click();
  const dialog = page.locator("#project-issue-dialog");
  const title = dialog.getByLabel("Issue title");
  const body = dialog.getByLabel("Issue description");
  const held = Promise.withResolvers();
  await page.route("**/api/project", async route => { await held.promise; await route.continue(); }, { times: 1 });
  try {
    await title.fill("First draft");
    await expect(project.locator(".issue-name")).toHaveText("First draft");
    await expect(title).toBeEditable();
    await expect(body).toBeEditable();
    await expect(project.locator("#project-issue-dialog-title button")).toBeEnabled();
    await title.fill("Latest draft");
    await dialog.locator("#issue-priority").click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await body.fill("Still typing");
    await expect(body).toBeFocused();
    expect((await read()).title).toBe("Build");
  } finally { held.resolve(); }
  await expect.poll(read).toMatchObject({ title: "Latest draft", priority: "High", description: "Still typing" });
  expect((await read()).activity.map(entry => entry.text)).toEqual(["Updated priority to High"]);
  await expect(body).toBeFocused();
  await page.route("**/api/project", route => route.fulfill({ status: 503, json: { error: "Unavailable" } }), { times: 1 });
  await title.fill("Keep me");
  await expect(dialog.getByRole("alert")).toContainText("Issue not saved");
  await expect(title).toHaveValue("Keep me");
  await title.fill("Recovered");
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect.poll(read).toMatchObject({ title: "Recovered" });
  await expect(dialog.locator(".issue-activity li span")).toHaveText(["Updated priority to High"]);
  await dialog.getByLabel("Issue labels").fill("api, ux");
  await dialog.getByLabel("Issue labels").press("Escape");
  await expect(dialog).toBeHidden();
  expect((await read()).labels).toEqual(["api", "ux"]);
});

test("issue edits preserve concurrent work, links, comments and dependencies through review", async ({ page, request }) => {
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  const button = name => page.getByRole("button", { name, exact: true });
  const issue = page.locator("#project-issue-dialog");
  const read = async () => (await request.get(projectUrl, { headers })).json();
  const saved = () => expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  for (const title of ["Design", "Build"]) {
    await project.getByRole("button", { name: "New issue", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New issue" });
    await dialog.getByLabel("Issue title").fill(title);
    await dialog.getByRole("button", { name: "Create issue" }).click();
    await saved();
    await expect(issue.locator("#issue-title")).toHaveValue(title);
    if (title === "Design") await issueAction(page, "Back to issues");
  }
  await expect(issue.locator(".issue-content-tools button")).toHaveCount(1);
  await issueAction(page, "Link issue");
  await issue.locator("#issue-relation").fill("Design");
  const design = page.getByRole("option", { name: "Design", exact: true });
  await expect(design.locator(".issue-symbol")).toBeVisible();
  await design.click();
  await issue.locator("#issue-status").click();
  await page.getByRole("option", { name: "In review", exact: true }).click();
  await expect.poll(async () => (await read()).plan.issues[1].status).toBe("In review");
  await issue.locator("#issue-session").click();
  await page.getByRole("combobox", { name: "Search sessions" }).fill("Payments");
  await page.getByRole("option", { name: /Payments API/ }).click();
  await saved();
  await expect(button("Collapse session Payments API")).toBeVisible();
  await issue.getByLabel("Issue comment").fill("Ready to verify");
  const posting = Promise.withResolvers();
  await page.route("**/api/project", async route => { await posting.promise; await route.continue(); }, { times: 1 });
  try {
    await button("Comment").click();
    await expect(button("Comment")).toBeDisabled();
    await expect(project.locator("#project-health")).toBeEnabled();
    await issue.getByLabel("Issue comment").press("Control+Enter");
  } finally { posting.resolve(); }
  await saved();
  await expect(issue.locator(".issue-activity").getByText("Ready to verify")).toHaveCount(1);
  const data = await read();
  expect(data.plan.issues[1]).toMatchObject({ sessionIds: [PAYMENTS], status: "In review", relations: [{ type: "Blocked by", issueId: 1 }] });
  await issue.getByLabel("Issue title").fill("My draft");
  data.plan.issues[1].title = "Concurrent edit";
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  await expect(issue.getByRole("alert")).toContainText("issue changed");
  await expect(issue.getByLabel("Issue title")).toHaveValue("My draft");
  expect((await read()).plan.issues[1].title).toBe("Concurrent edit");
  await button("Reload issue").click();
  await expect(issue.getByLabel("Issue title")).toHaveValue("Concurrent edit");
  await button("Manage sessions").click();
  await button("Unlink session Payments API").click();
  await saved();
  await issueAction(page, "Back to issues");
  await button("Open issue Design").click();
  await expect(issue.locator(".issue-relations")).toContainText("Blocks");
  await issueAction(page, "Link issue");
  await expect(issue.locator("#issue-relation")).toBeDisabled();
  await issueAction(page, "Delete issue");
  await button("Delete").click();
  await saved();
  expect((await read()).plan.issues).toMatchObject([{ id: 2, title: "Concurrent edit", sessionIds: [], relations: [] }]);
});

for (const width of [1440, 320]) test.describe(`project overview at ${width}px`, () => {
  const phone = width === 320;
  test.use({ viewport: { width, height: phone ? 740 : 900 }, hasTouch: phone, isMobile: phone, colorScheme: "dark" });

  test("assignment and parent pickers show recent activity first", async ({ page, request }, info) => {
    const earlier = "2026-01-02T12:00:00Z", latest = "2026-01-04T12:00:00Z";
    for (const [id, historyUpdatedAt] of [[DOCS, latest], [PAYMENTS, earlier]]) {
      expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id, patch: { cwd, historyUpdatedAt } } })).ok()).toBe(true);
    }
    const data = await (await request.get(projectUrl, { headers })).json();
    const issues = ["Build", "Plan without history", "Plan updated", "Plan commented"].map((title, i) => ({
      id: i + 1, title, status: "Todo", priority: "None", description: "", labels: [], sessionIds: [], relations: [], activity: [],
    }));
    issues[2].activity.push({ kind: "change", at: earlier, text: "Updated status" });
    issues[3].activity.push({ kind: "change", at: "2026-01-01T00:00:00Z", text: "Created" },
      { kind: "comment", at: latest, text: "Ready" });
    data.plan = { nextIssue: 5, milestones: [], issues, resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    await project.getByRole("tab", { name: "Issues" }).click();
    await project.getByRole("button", { name: "Open issue Build" }).click();
    for (const [label, search, expected] of [
      ["Assign session", "Search sessions", ["Documentation build", "Payments API"]],
      ["Parent issue", "Search parent issues", ["Plan commented", "Plan updated", "Plan without history"]],
    ]) {
      const trigger = project.getByRole("button", { name: label, exact: true });
      const popup = page.getByRole("dialog", { name: label, exact: true });
      const rows = popup.getByRole("option");
      if (phone) await trigger.tap();
      else await trigger.press("Enter");
      const input = popup.getByRole("combobox", { name: search });
      if (phone) await expect(popup).toBeFocused();
      else await expect(input).toBeFocused();
      await expect(rows).toHaveText(expected);
      await expectMenuSpacing(rows);
      await expect(popup).toBeInViewport({ ratio: 1 });
      if (!phone) await rows.first().hover();
      await page.screenshot({ path: info.outputPath(`${label}.png`), fullPage: true, animations: "disabled" });
      if (phone) {
        await input.tap();
        await expect(input).toBeFocused();
      }
      await input.fill(label === "Assign session" ? "Payments" : "Plan");
      await expect(rows).toHaveText(label === "Assign session" ? ["Payments API"] : expected);
      await input.press("Escape");
      await expect(popup).toBeHidden();
      await expect(trigger).toBeFocused();
    }
  });

  async function toggleDate(date) {
    const activate = () => phone ? date.tap() : date.click();
    const open = date.and(date.page().locator("input:open"));
    const value = await date.inputValue();
    const background = () => date.evaluate(input => getComputedStyle(input.closest("label")).backgroundColor);
    if (!phone) await date.hover();
    const beforeClick = await background();
    await activate();
    await expect(open).toHaveCount(1);
    expect(await background()).toBe(beforeClick);
    await activate();
    await expect(open).toHaveCount(0);
    await expect(date).toHaveValue(value);
  }

  test("milestone dates edit in place without opening, filtering or reordering", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestones = ["Preview", "Launch"].map(title => ({ id: crypto.randomUUID(), title }));
    data.plan = { nextIssue: 1, milestones, issues: [], updates: [], resources: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const saved = async () => (await (await request.get(projectUrl, { headers })).json()).plan.milestones;
    const overview = project.locator(".project-overview").getByLabel("Target date for Preview");
    if (!phone) await project.getByLabel("Edit milestone Preview").hover();
    await page.screenshot({ path: info.outputPath("set-target-date.png"), fullPage: true, animations: "disabled" });
    await toggleDate(overview);
    await overview.fill("2027-06-10");
    await expect.poll(saved).toEqual([{ ...milestones[0], targetDate: "2027-06-10" }, milestones[1]]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await project.getByRole("tab", { name: "Issues" }).click();
    if (phone) {
      await project.getByRole("button", { name: "Project insights" }).tap();
      await expect(project.getByRole("separator", { name: "Resize project insights" })).toBeHidden();
    }
    const panel = project.locator(".issue-insights");
    const date = panel.getByLabel("Target date for Preview");
    await expect(date).toHaveValue("2027-06-10");
    await toggleDate(date);
    await date.fill("2027-07-12");
    await expect.poll(saved).toEqual([{ ...milestones[0], targetDate: "2027-07-12" }, milestones[1]]);
    await expect(panel.getByLabel("Filter by Preview")).toHaveAttribute("aria-pressed", "false");
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.screenshot({ path: info.outputPath("issue-split.png"), fullPage: true, animations: "disabled" });
    await date.fill("");
    await expect.poll(saved).toEqual(milestones);
  });

  test("project date toggles again after Escape and outside dismissal", async ({ page }) => {
    const project = await openProject(page);
    const date = project.getByLabel("Project target date");
    await toggleDate(date);
    await date.press("Enter");
    await expect(project.locator("input:open")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(project.locator("input:open")).toHaveCount(0);
    await toggleDate(date);
    await date.press("Space");
    await expect(project.locator("input:open")).toHaveCount(1);
    await project.getByLabel("Project name").click();
    await expect(project.locator("input:open")).toHaveCount(0);
    await toggleDate(date);
  });

  test("issue display groups, orders and remembers the view while filters stay temporary", async ({ page, request }, info) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.emulateMedia({ colorScheme: "light" });
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestone = { id: crypto.randomUUID(), title: "Beta" };
    const base = { status: "Todo", priority: "Low", description: "", labels: [], sessionIds: [], relations: [], activity: [] };
    const finished = (days, title, id) => ({ ...base, id, title, status: "Done",
      activity: [{ kind: "change", text: "Updated status to Done", at: new Date(Date.now() - days * 86400000).toISOString() },
        { kind: "comment", text: "Comment", at: new Date().toISOString() }] });
    const issues = [
      { ...base, id: 1, title: "Parent", milestoneId: milestone.id },
      { ...base, id: 2, parentId: 1, title: "Child", labels: ["UI"] },
      { ...base, id: 3, title: "Fix", priority: "Urgent" },
      finished(45, "Old", 4), finished(1, "Recent", 5),
    ];
    data.plan = { nextIssue: 6, milestones: [milestone], issues, updates: [], resources: [] };
    const saved = await (await request.put("/api/project", { headers, data })).json();
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    const button = name => page.getByRole("button", { name, exact: true });
    const select = async (id, label) => {
      await activate(page.locator(`#issue-${id}`));
      await activate(page.getByRole("option", { name: label, exact: true }));
    };
    await activate(project.getByRole("tab", { name: "Issues" }));
    const names = project.locator(".issue-name");
    await activate(button("Display options"));
    const display = page.getByRole("dialog", { name: "Display options" });
    const bounds = await display.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(await display.locator("#issue-view-subgroup > span").first().evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("display-options.png"), animations: "disabled" });
    await select("view-ordering", "Priority");
    await expect(names).toHaveText(["Fix", "Parent", "Child", "Old", "Recent"]);
    await activate(button("Reverse ordering"));
    await expect(names.first()).toHaveText("Parent");
    await activate(display.getByRole("switch", { name: "Order completed by recency" }));
    await expect(names.last()).toHaveText("Old");
    await select("view-completed", "Past week");
    await expect(names).toHaveText(["Parent", "Child", "Fix", "Recent"]);
    await activate(display.getByRole("switch", { name: "Show sub-issues" }));
    await select("view-grouping", "Priority");
    await select("view-subgroup", "Status");
    await expect(project.locator(".issue-subgroup")).toHaveText(["Todo", "Todo", "Done"]);
    await activate(button("Reverse grouping"));
    await expect(names).toHaveText(["Parent", "Recent", "Fix"]);
    await activate(button("Board"));
    await activate(button("Display options"));
    await activate(button("Filter issues"));
    const filters = page.getByRole("dialog", { name: "Filter issues" });
    await expectMenuSpacing(filters.locator(".filter-fields .context-item"));
    const status = filters.locator("#issue-filter-status");
    if (phone) await status.tap();
    else await status.hover();
    const options = filters.locator(".filter-choices");
    await expectMenuSpacing(options.getByRole("option"));
    const boundsFilter = await filters.boundingBox(), choices = await options.boundingBox();
    if (!phone) expect(choices.x + choices.width).toBeLessThanOrEqual(boundsFilter.x + 1);
    expect(choices.x).toBeGreaterThanOrEqual(0);
    expect(choices.x + choices.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: info.outputPath("project-issue-filter.png"), animations: "disabled" });
    await options.getByRole("combobox").fill("tod");
    await activate(options.getByRole("option", { name: "Todo", exact: true }));
    await select("filter-milestone", "Beta");
    await expect(page.locator("#issue-filter-milestone .milestone-mark")).toBeVisible();
    await expect(names).toHaveText(["Parent"]);
    await select("filter-priority", "Urgent");
    await expect(names).toHaveCount(0);
    await activate(button("Clear filters"));
    await expect(names).toHaveCount(3);
    await activate(button("Filter issues"));
    await page.reload();
    await expect(project.locator(".issue-board .issue-name")).toHaveText(["Parent", "Recent", "Fix"]);
    await activate(button("Display options"));
    await select("view-grouping", "No grouping");
    await expect(page.locator("#issue-view-subgroup")).toBeDisabled();
    await expect(project.locator(".issue-column")).toHaveCount(1);
    await activate(display.getByRole("switch", { name: "Show sub-issues" }));
    await select("view-grouping", "Milestone");
    const beta = project.locator('.issue-column[aria-label="Beta"]');
    await expect(beta.locator(".issue-group-toggle .milestone-mark")).toBeVisible();
    await expect(beta.locator(".issue-name")).toHaveText(["Parent", "Child"]);
    await activate(button("Display options"));
    if (!phone) {
      await beta.getByLabel("Open issue Parent", { exact: true }).click();
      await expectWorkspaceEditor(page);
      await issueAction(page, "Back to issues");
    }
    await activate(button("Filter issues"));
    await select("filter-label", "UI");
    await expect(names).toHaveText(["Child"]);
    await page.reload();
    await expect(names).toHaveCount(4);
    expect((await (await request.get(projectUrl, { headers })).json()).revision).toBe(saved.revision);
    expect(errors).toEqual([]);
  });

  test("slow issue loads keep the toolbar stable and compact menus work on first use", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const issues = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1, title: `Task ${i}`, status: "Todo", priority: "High", description: "", labels: [], sessionIds: [], relations: [], activity: [],
    }));
    data.plan = { nextIssue: 101, milestones: [], issues, updates: [], resources: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const held = Promise.withResolvers();
    await page.route("**/api/project?*", async route => { await held.promise; await route.continue(); });
    const project = await openProjectDirectory(page, cwd);
    const create = project.getByLabel("New issue", { exact: true });
    const activate = locator => phone ? locator.tap() : locator.click();
    await expect(create).toBeDisabled();
    await activate(project.getByRole("tab", { name: "Issues" }));
    const toolbar = project.locator(".project-view-bar");
    await expect(project.getByLabel("Display options", { exact: true })).toBeVisible();
    await expect(project).not.toContainText("No issues yet");
    await page.evaluate(() => document.fonts.ready);
    const before = await toolbar.boundingBox();
    const plus = await create.boundingBox();
    await page.screenshot({ path: info.outputPath("pending-issues.png"), animations: "disabled" });
    held.resolve();
    const rows = project.locator(".issue-row");
    await expect(rows).toHaveCount(100);
    await expect(create).toBeEnabled();
    expect(await toolbar.boundingBox()).toEqual(before);
    expect(await create.boundingBox()).toEqual(plus);
    await activate(project.getByRole("tab", { name: "Activity" }));
    const updates = await project.getByRole("region", { name: "Project updates" }).elementHandle();
    await activate(project.getByRole("tab", { name: "Overview" }));
    await activate(project.getByRole("tab", { name: "Activity" }));
    expect(await updates.evaluate(el => el.isConnected && el.getClientRects().length > 0)).toBe(true);
    await activate(project.getByRole("tab", { name: "Issues" }));
    const last = rows.last().locator(".issue-open");
    const scroller = project.locator(phone ? "#project-content" : ".issue-browser");
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    const offset = await scroller.evaluate(el => el.scrollTop);
    expect(offset).toBeGreaterThan(0);
    await activate(last);
    await expect(project.getByLabel("Issue title")).toHaveValue("Task 99");
    await page.keyboard.press("Escape");
    await expect(last).toBeFocused();
    await expect(scroller).toHaveJSProperty("scrollTop", offset);
    await scroller.evaluate(el => { el.scrollTop = 0; });
    const priority = project.locator("#issue-priority-1");
    const title = rows.first().locator(".issue-open");
    const initial = await title.boundingBox();
    await activate(priority);
    await activate(page.getByRole("option", { name: "Low", exact: true }));
    await expect(priority.locator("[data-priority=Low]")).toBeVisible();
    expect(await title.boundingBox()).toEqual(initial);
    if (!phone) {
      await priority.press("Shift+Tab");
      await expect(project.locator("#issue-status-1")).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("listbox", { name: "Status of Task 0" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(project.locator("#issue-status-1")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(priority).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("option", { name: "Low", exact: true })).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Escape");
      await expect(priority).toBeFocused();
    }
    await page.screenshot({ path: info.outputPath("loaded-issues.png"), animations: "disabled" });
    const row = await rows.first().elementHandle();
    await issueLayout(page, "Board");
    await expect(project.locator(".issue-board .issue-row")).toHaveCount(100);
    expect(await row.evaluate(el => el.isConnected)).toBe(true);
  });

  test("health can be unset and priority icons follow the issue from creation to list", async ({ page }, info) => {
    if (phone) await page.emulateMedia({ colorScheme: "light" });
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    const option = name => page.getByRole("option", { name, exact: true });
    const health = project.locator("#project-health");
    await activate(health);
    await expect(page.getByRole("option")).toHaveText(["On track", "At risk", "Off track"]);
    await activate(option("On track"));
    await expect(health.locator("[data-health='On track']")).toBeVisible();
    await activate(health);
    await expect(page.getByRole("option").last()).toHaveText("Not set");
    await page.screenshot({ path: info.outputPath("health.png"), fullPage: true, animations: "disabled" });
    await activate(option("Not set"));
    await expect(health).toHaveText("Health");
    await expect(health).toBeEnabled();
    await page.reload();
    await expect(health).toHaveText("Health");
    const create = project.getByRole("button", { name: "New issue", exact: true });
    await expect(create).toHaveText("");
    await expect(create.locator(".icon-plus")).toBeVisible();
    await expect(project.locator(".issue-toolbar")).toBeHidden();
    const position = await create.boundingBox();
    const tabs = await project.getByRole("tablist", { name: "Project view" }).boundingBox();
    expect(position.y + position.height / 2).toBeCloseTo(tabs.y + tabs.height / 2, 0);
    await activate(create);
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Issue title").fill("Polish the release");
    const priority = dialog.locator("#issue-priority");
    await activate(priority);
    await expect(page.getByRole("option").locator("svg[data-priority]")).toHaveCount(5);
    await activate(option("High"));
    await expect(priority.locator("[data-priority='High']")).toBeVisible();
    await activate(priority);
    await expect.poll(() => page.getByRole("listbox").evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    await page.screenshot({ path: info.outputPath("priority.png"), fullPage: true, animations: "disabled" });
    await activate(option("Medium"));
    await activate(dialog.getByRole("button", { name: "Create issue" }));
    await expect(page.locator("#issue-detail #issue-title")).toHaveValue("Polish the release");
    await activate(project.locator("#project-issue-dialog-title button"));
    expect(await create.boundingBox()).toEqual(position);
    await expect(project.locator(".issue-list")).toBeVisible();
    await expect(project.locator("#issue-priority-1 [data-priority='Medium']")).toBeVisible();
    await activate(project.getByRole("tab", { name: "Overview" }));
    const add = project.getByRole("button", { name: "New session in project", exact: true });
    const heading = await project.getByLabel("Toggle sessions").boundingBox();
    const hit = await add.boundingBox();
    expect(hit.x - heading.x - heading.width).toBeGreaterThan(2);
    expect(hit.x - heading.x - heading.width).toBeLessThan(8);
    if (phone) {
      expect(hit.width).toBeGreaterThanOrEqual(44);
    } else {
      const surface = button => button.evaluate(el => {
        const style = getComputedStyle(el, "::before");
        return [style.width, style.height, style.backgroundColor, getComputedStyle(el.querySelector("svg")).width];
      });
      const sidebar = page.locator("#session-add");
      await sidebar.hover();
      const reference = await surface(sidebar);
      await add.hover();
      expect(await surface(add)).toEqual(reference);
    }
    await page.screenshot({ path: info.outputPath("project-sections.png"), fullPage: true, animations: "disabled" });
  });

  test("milestones, issues and sessions share the sidebar row geometry", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestones = [
      { id: crypto.randomUUID(), title: "基础 Agent 对话服务器/client 实现", targetDate: "2027-06-10" },
      { id: crypto.randomUUID(), title: "前端优化", targetDate: "2027-06-08" },
    ];
    const issues = [milestones[0], ...Array(12).fill(milestones[1])].map(({ id, title }, index) => ({
      id: index + 1, title, milestoneId: id,
      status: index ? "Done" : "Todo", priority: "None",
      description: "", labels: [], sessionIds: [], relations: [], activity: [],
    }));
    data.plan = { nextIssue: issues.length + 1, milestones, issues, resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const metrics = row => row.evaluate(el => {
      const title = getComputedStyle(el.querySelector(".inventory-title, .project-name"));
      return [el.offsetHeight, title.fontSize, title.lineHeight, getComputedStyle(el).borderRadius];
    });
    const session = project.locator(".session-card").first();
    const reference = await metrics(session);
    const first = project.locator(".milestone-open").first();
    if (!phone) {
      expect(await metrics(page.locator("#session-list .project-open").first())).toEqual(reference);
      await first.hover();
    }
    expect(await metrics(first)).toEqual(reference);
    expect(await metrics(project.getByLabel("New milestone"))).toEqual(reference);
    const gap = await session.evaluate(el => getComputedStyle(el.closest(".project-sessions")).rowGap);
    await expect(project.locator(".project-overview .milestone-list")).toHaveCSS("row-gap", gap);
    await expect(project.locator(".plan-milestone-progress").first()).toHaveCSS("height", `${reference[0]}px`);
    const checkStats = async section => {
      const stats = section.locator(".milestone-stats");
      await expect(stats).toHaveText(["1 issue · 0%", "12 issues · 100%"]);
      const columns = await stats.evaluateAll(rows => rows.map(row =>
        [...row.children].map(cell => cell.getBoundingClientRect().right)));
      expect(columns[1]).toEqual(columns[0]);
      const dates = await section.locator(".plan-milestone time").evaluateAll(rows => rows.map(row => {
        const { left, right } = row.getBoundingClientRect();
        return [left, right];
      }));
      expect(dates).toHaveLength(2);
      expect(dates[1]).toEqual(dates[0]);
    };
    await checkStats(project.locator(".project-overview .milestone-list"));
    expect(await project.locator(".project-scroll").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.screenshot({ path: info.outputPath("inventory-rows.png"), fullPage: true, animations: "disabled" });
    await project.getByRole("tab", { name: "Issues" }).click();
    expect(await metrics(project.locator(".issue-open").first())).toEqual(reference);
    await expect(project.locator(".issue-list").first()).toHaveCSS("row-gap", gap);
    const panel = project.locator(".issue-insights");
    const toggle = project.getByRole("button", { name: "Project insights" });
    if (phone) await toggle.tap();
    const filter = panel.getByLabel("Filter by 前端优化");
    if (!phone) {
      await filter.locator(".inventory-title").hover();
      await expect(filter).not.toHaveAttribute("title");
      await expect(filter.locator(".inventory-title")).not.toHaveAttribute("title");
    }
    await filter.click();
    if (phone) await toggle.tap();
    await checkStats(panel);
    await expect(filter.locator(".milestone-mark + .inventory-title + .icon-check")).toBeVisible();
    if (!phone) {
      const other = panel.getByLabel("Filter by 基础", { exact: false });
      await other.hover();
      await expect(other).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    }
    await filter.click();
    await expect(project.locator(".issue-row")).toHaveCount(issues.length);
  });

  test("milestones drag across rows without opening an editor or changing the active filter", async ({ page, request, browserName }) => {
    test.skip(phone && browserName !== "chromium", "Touch input uses CDP");
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestones = ["Alpha", "Beta", "Launch"].map(title => ({ id: crypto.randomUUID(), title }));
    data.plan = { nextIssue: 1, milestones, issues: [], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const saved = () => expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
    const overview = project.locator(".milestone-open .inventory-title");
    const choices = project.locator(".issue-insights .milestone-list .inventory-title");
    const touch = phone && await page.context().newCDPSession(page);
    async function drag(from, to) {
      await from.scrollIntoViewIfNeeded();
      await expect(from).toHaveCSS("cursor", "default");
      const source = await from.boundingBox(), target = await to.boundingBox();
      const x = source.x + 40, y = source.y + source.height / 2;
      const end = target.y + target.height / 2;
      if (touch) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        await expect(project.locator('[data-milestone-id][data-dragging="true"]')).toHaveCount(1);
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: end }] });
      } else {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, end, { steps: 6 });
      }
    }
    async function drop() {
      if (touch) await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      else await page.mouse.up();
      await saved();
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
    await expect(overview).toHaveText(["Alpha", "Beta", "Launch"]);
    await drag(project.getByLabel("Edit milestone Alpha"), project.getByLabel("Edit milestone Launch"));
    await expect(overview).toHaveText(["Beta", "Launch", "Alpha"]);
    await drop();
    await project.getByLabel("View issues for Alpha").click();
    if (phone) await project.getByRole("button", { name: "Project insights" }).tap();
    await expect(choices).toHaveText(["Beta", "Launch", "Alpha"]);
    const alpha = project.getByLabel("Filter by Alpha");
    const beta = project.getByLabel("Filter by Beta");
    await drag(alpha, beta);
    await expect(choices).toHaveText(["Alpha", "Beta", "Launch"]);
    if (touch) await touch.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    else { await page.keyboard.press("Escape"); await page.mouse.up(); }
    await expect(choices).toHaveText(["Beta", "Launch", "Alpha"]);
    await expect(alpha).toHaveAttribute("aria-pressed", "true");
    await expect(project.locator(".issue-insights [data-dragging]")).toHaveCount(0);
    await drag(alpha, beta);
    await drop();
    await expect(alpha).toHaveAttribute("aria-pressed", "true");
    await expect(choices).toHaveText(["Alpha", "Beta", "Launch"]);
    await beta.press("Alt+ArrowUp");
    await saved();
    await expect(beta).toBeFocused();
    await project.getByRole("tab", { name: "Overview" }).click();
    await page.reload();
    await expect(overview).toHaveText(["Beta", "Alpha", "Launch"]);
  });

  test("formatted project descriptions, grouped issues and milestone insights", async ({ page, request }, info) => {
    await page.emulateMedia({ colorScheme: "light" });
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestone = { id: crypto.randomUUID(), title: "开发第一版" };
    data.summary = "Payment service";
    const issue = { description: "", priority: "High", labels: [], sessionIds: [], relations: [], activity: [] };
    data.plan = { nextIssue: 4, milestones: [milestone], resources: [], updates: [], issues: [
      { ...issue, id: 1, title: "开发第一版 server", status: "In progress", milestoneId: milestone.id, dueDate: "2027-12-21" },
      { ...issue, id: 2, title: "API contract", status: "Done", milestoneId: milestone.id },
      { ...issue, id: 3, title: "Launch", status: "Todo" },
    ] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const description = project.getByRole("textbox", { name: "Project description" });
    await description.click();
    await page.keyboard.press("Control+b");
    await page.keyboard.insertText("第一版");
    await project.getByRole("tab", { name: "Issues" }).click();
    const panel = project.getByRole("complementary", { name: "Project insights" });
    const toggle = project.getByRole("button", { name: "Project insights" });
    await expect(toggle).toHaveAttribute("aria-expanded", String(!phone));
    if (phone) await toggle.tap();
    await expect(panel.locator("dd")).toHaveText(["3", "1", "1"]);
    const progress = panel.getByRole("button", { name: "Toggle progress" });
    const stats = panel.locator(".plan-section-body:has(.issue-stats)");
    await expectDisclosure(progress, stats, false);
    await expectDisclosure(progress, stats, true);
    await panel.getByRole("button", { name: /Project priority/ }).click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
    await panel.getByLabel("Filter by 开发第一版").click();
    await expect(project.locator(".issue-row")).toHaveCount(2);
    if (phone) await toggle.tap();
    await expect(panel.locator("dd")).toHaveText(["2", "1", "1"]);
    const list = project.locator(".issue-browser");
    if (!phone) expect((await panel.boundingBox()).x).toBeGreaterThan((await list.boundingBox()).x + (await list.boundingBox()).width);
    await page.screenshot({ path: info.outputPath("issue-insights.png"), animations: "disabled" });
    if (phone) await toggle.tap();
    const group = list.getByLabel("Toggle In progress issues");
    await group.click();
    await expect(list.getByLabel("Open issue 开发第一版 server")).toBeHidden();
    await group.click();
    await list.getByLabel("New issue in In progress").click();
    await expect(page.locator("#issue-status")).toHaveText("In progress");
    await page.getByLabel("Close New issue").click();
    expect(await project.locator(".project-scroll").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await project.locator(".project-view-bar").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.reload();
    await project.getByRole("tab", { name: "Overview" }).click();
    await expect(description.locator("strong")).toHaveText("第一版");
    await expect(project.getByLabel("Project summary")).toHaveValue("Payment service");
    expect((await (await request.get(projectUrl, { headers })).json()).priority).toBe("High");
  });

  test("sub-issues show parent progress and a single plain milestone name", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestones = ["Release", "Follow-up"].map(title => ({ id: crypto.randomUUID(), title }));
    const parent = { id: 1, title: "Rollout", status: "Done", priority: "None", description: "", labels: [],
      milestoneId: milestones[0].id, sessionIds: [], relations: [], activity: [] };
    const child = { ...parent, id: 2, parentId: 1, title: "Smoke test", status: "Todo", milestoneId: undefined };
    data.plan = { nextIssue: 6, milestones, resources: [], updates: [], issues: [parent, { ...child, description: "Check rollout.\n\n".repeat(60) },
      { ...child, id: 3, title: "Design", status: "Done" }, { ...child, id: 4, title: "Old plan", status: "Canceled" },
      { ...parent, id: 5, title: "Next rollout", milestoneId: milestones[1].id }] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    await activate(project.getByRole("tab", { name: "Issues" }));
    await activate(project.getByLabel("Open issue Rollout"));
    const detail = project.locator("#issue-detail");
    const parentField = detail.locator(".issue-properties #issue-parent");
    await expect(parentField).toHaveText("Set parent");
    const toggle = detail.getByRole("button", { name: /^Sub-issues/ });
    await expect(toggle).toContainText("1/2");
    const row = detail.getByLabel("Open issue Smoke test");
    await expect(row).toHaveText("Smoke test");
    await expectDisclosure(toggle, detail.locator(".sub-issue-list"), false);
    await expect(row).toBeHidden();
    await expectDisclosure(toggle, detail.locator(".sub-issue-list"), true);
    await page.screenshot({ path: info.outputPath("sub-issues.png"), animations: "disabled" });
    const status = detail.getByRole("button", { name: "Status of Smoke test" });
    await activate(status.locator(".issue-symbol"));
    const menu = page.getByRole("listbox", { name: "Status of Smoke test" });
    await expect(menu.getByRole("option", { name: "Todo" })).toHaveAttribute("aria-selected", "true");
    await page.screenshot({ path: info.outputPath("sub-issue-status.png"), animations: "disabled", fullPage: true });
    await activate(menu.getByRole("option", { name: "Done" }));
    await expect(toggle).toContainText("2/2");
    await expect(detail.locator("#issue-title")).toHaveValue("Rollout");
    await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).plan.issues[1]).toMatchObject({
      status: "Done", parentId: 1, activity: [{ text: "Changed status from Todo to Done" }],
    });
    await activate(row);
    const line = detail.locator(".issue-parent-line");
    const header = project.locator("#project-issue-header");
    const parentCrumb = header.getByRole("button", { name: "Rollout", exact: true });
    await expect(parentCrumb).toBeVisible();
    await expect(header.locator(".icon-forward")).toHaveCount(2);
    await expect(header.locator(".issue-crumb .project-crumb")).toHaveText(["Rollout", "Smoke test"]);
    await expect(header).not.toContainText("PAYMENTS-");
    await expect(header.locator(".issue-symbol")).toHaveCount(2);
    await page.screenshot({ path: info.outputPath("sub-issue-header.png"), fullPage: true, animations: "disabled" });
    const currentTitle = header.locator("#project-issue-dialog-title .project-crumb");
    await expect(header.getByRole("button", { name: "Smoke test", exact: true })).toHaveCount(0);
    const scroll = phone ? detail : detail.locator(".issue-main");
    await expect.poll(() => scroll.evaluate(el => { el.scrollTop = 160; return el.scrollTop; })).toBe(160);
    await activate(currentTitle);
    await expect(detail).toHaveAttribute("data-issue-id", "2");
    expect(await scroll.evaluate(el => el.scrollTop)).toBe(160);
    if (phone) {
      const copy = header.locator(".issue-crumb:not(.issue-parent-crumb) .issue-copy-id");
      await copy.tap();
      await expect(copy).toHaveAccessibleName("Issue ID copied");
      expect(await scroll.evaluate(el => el.scrollTop)).toBe(160);
    }
    if (!phone) {
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      for (const [index, key] of ["PAYMENTS-1", "PAYMENTS-2"].entries()) {
        const crumb = header.locator(".issue-crumb").nth(index);
        const title = crumb.locator(".project-crumb");
        const copy = crumb.locator(".issue-copy-id");
        const box = await title.boundingBox();
        await expect(copy).toHaveCSS("opacity", "0");
        await title.hover({ position: { x: 8, y: 14 } });
        await expect(title.locator("span")).toHaveCSS("cursor", "default");
        await expect(copy).toHaveCSS("opacity", "1");
        expect(await title.boundingBox()).toEqual(box);
        const overlay = await copy.boundingBox();
        expect(overlay.x + overlay.width).toBeCloseTo(box.x + box.width, 0);
        await copy.click();
        await expect(copy).toHaveAccessibleName("Issue ID copied");
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(key);
        await expect(detail.locator("#issue-title")).toHaveValue("Smoke test");
        await detail.hover();
        await expect(copy).toHaveCSS("opacity", "0");
      }
    }
    await activate(parentCrumb);
    await expect(detail.locator("#issue-title")).toHaveValue("Rollout");
    await expect(header.locator(".icon-forward")).toHaveCount(1);
    await activate(row);
    await activate(line.getByText("Sub-issue of", { exact: true }));
    await expect(page.getByRole("combobox", { name: "Search parent issues" })).toHaveCount(0);
    await expect(line.getByRole("button")).toHaveCount(1);
    await expect(line.locator(".issue-key")).toHaveText("PAYMENTS-1");
    expect(await line.locator(".issue-key").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(line.locator(".issue-symbol")).toHaveAttribute("data-status", "Done");
    await expect(line.locator(".sub-issue-progress")).toHaveText("2/2");
    await expect(parentField).toHaveText("Rollout");
    const field = detail.locator("#issue-milestone");
    await expect(field).toHaveText("Release");
    await expect(field.locator(".milestone-mark")).toBeVisible();
    expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("sub-issue-parent.png"), animations: "disabled" });
    await activate(field);
    await expect(page.getByRole("option", { name: "Release", exact: true })).toHaveCount(1);
    await activate(page.getByRole("option", { name: "Follow-up" }));
    await expect(field).toHaveText("Follow-up");
    await activate(field);
    await activate(page.getByRole("option", { name: "Use parent milestone" }));
    await expect(field).toHaveText("Release");
    await activate(line.getByLabel("Open parent issue"));
    await expect(detail.locator("#issue-title")).toHaveValue("Rollout");
    await activate(row);
    await activate(parentField);
    await activate(page.getByRole("option", { name: "Next rollout", exact: true }));
    await expect(parentField).toHaveText("Next rollout");
    await expect(line).toContainText("Next rollout");
    await expect(header.locator(".issue-parent-crumb .project-crumb")).toHaveText("Next rollout");
    await expect(field).toHaveText("Follow-up");
    await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).plan.issues[1].parentId).toBe(5);
    await activate(parentField);
    await activate(page.getByRole("option", { name: "None", exact: true }));
    await expect(parentField).toHaveText("Set parent");
    await expect(line).toBeHidden();
    await expect(header.locator(".issue-parent-crumb")).toHaveCount(0);
    await expect(field).toHaveText("Set milestone");
  });

  test("nested sub-issues can be created, folded and edited from inventory rows", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestone = { id: crypto.randomUUID(), title: "Release" };
    const root = { id: 1, title: "Rollout", status: "Todo", priority: "None", description: "", labels: [],
      sessionIds: [], relations: [], activity: [] };
    data.plan = { nextIssue: 4, milestones: [milestone], resources: [], updates: [], issues: [
      { ...root, milestoneId: milestone.id }, { ...root, id: 2, title: "Build", parentId: 1 },
      { ...root, id: 3, title: "Deploy", parentId: 1 },
    ] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    const list = project.locator("#issue-browser");
    const detail = project.locator("#issue-detail");
    await activate(project.getByRole("tab", { name: "Issues" }));
    await activate(list.getByLabel("Open issue Build"));
    await activate(detail.getByLabel("Add sub-issue", { exact: true }));
    const draft = detail.getByRole("region", { name: "New sub-issue" });
    await expect(draft.getByLabel("Parent issue")).toHaveText("Build");
    await expect(draft.getByLabel("Issue milestone")).toHaveText("Release");
    await draft.getByLabel("Sub-issue title").fill("Verify");
    await activate(draft.getByRole("button", { name: "Create", exact: true }));
    await expect(draft).toBeHidden();
    await activate(detail.locator("#issue-parent"));
    await expect(page.getByRole("option", { name: "Deploy" })).toBeVisible();
    await expect(page.getByRole("option", { name: /^(Build|Verify)$/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await activate(detail.getByLabel("Open parent issue"));
    const fold = detail.getByLabel("Sub-issues of Build");
    await activate(fold);
    const row = detail.getByLabel("Open issue Verify");
    await expect(row).toBeVisible();
    const iconX = name => detail.getByLabel(`Status of ${name}`).locator(".issue-symbol").evaluate(el => el.getBoundingClientRect().x);
    expect(await iconX("Verify")).toBeGreaterThan(await iconX("Build"));
    expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (!phone) {
      const status = detail.getByLabel("Status of Verify");
      await status.hover();
      await expect(status).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(row).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(row).not.toHaveCSS("background-color", await status.evaluate(el => getComputedStyle(el, "::before").backgroundColor));
      await row.hover();
      await expect(row).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(row).toHaveCSS("border-radius", await list.locator(".inventory-row").first().evaluate(el => getComputedStyle(el).borderRadius));
    }
    await page.screenshot({ path: info.outputPath("nested-issues.png"), fullPage: true, animations: "disabled" });
    await activate(detail.getByLabel("Status of Verify"));
    await activate(page.getByRole("option", { name: "Done", exact: true }));
    await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).plan.issues.at(-1))
      .toMatchObject({ parentId: 2, status: "Done" });
    await activate(row);
    await expect(detail.locator("#issue-milestone")).toHaveText("Release");
    await activate(detail.getByLabel("Open parent issue"));
    await activate(detail.getByLabel("Open parent issue"));
    await issueAction(page, "Back to issues");
    await expect(list.locator(".issue-name")).toHaveText(["Rollout", "Build", "Verify", "Deploy"]);
    await activate(list.getByLabel("Sub-issues of Build"));
    await expect(list.locator(".issue-name")).toHaveText(["Rollout", "Build", "Deploy"]);
    await activate(list.getByLabel("Sub-issues of Build"));
    await expect(list.getByLabel("Open issue Verify")).toBeVisible();
  });

  test("deleting an issue confirms without moving the editor and keeps sub-issues", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const issue = { id: 1, title: "Rollout", status: "Todo", priority: "None", description: "",
      labels: [], sessionIds: [], relations: [], activity: [] };
    data.plan = { nextIssue: 3, milestones: [], resources: [], updates: [],
      issues: [issue, { ...issue, id: 2, title: "Design", parentId: 1 }] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    await activate(project.getByRole("tab", { name: "Issues" }));
    await activate(project.getByLabel("Open issue Rollout"));
    const actions = project.getByRole("button", { name: "Issue actions" });
    const title = project.locator("#issue-title");
    const before = await title.boundingBox();
    const dialog = page.getByRole("dialog", { name: "Delete PAYMENTS-1?" });
    const open = async () => {
      await activate(actions);
      await activate(page.getByRole("menuitem", { name: "Delete issue" }));
      await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
      expect(await title.boundingBox()).toEqual(before);
    };
    await open();
    await expect(dialog).toContainText("Sub-issues will be kept.");
    await page.screenshot({ path: info.outputPath("delete-issue.png"), animations: "disabled", fullPage: true });
    if (phone) await activate(dialog.getByRole("button", { name: "Cancel" }));
    else await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(actions).toBeFocused();
    await expect(title).toHaveValue("Rollout");
    await open();
    await activate(dialog.getByRole("button", { name: "Delete", exact: true }));
    await expect(dialog).toBeHidden();
    await expect(project.locator(".issue-name")).toHaveText(["Design"]);
    const { plan } = await (await request.get(projectUrl, { headers })).json();
    expect(plan.issues).toHaveLength(1);
    expect(plan.issues[0].parentId).toBeUndefined();
  });

  test("issue activity renders safe Markdown only in comments", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const change = "Assigned session: **Review**";
    const issue = { id: 1, title: "Review notes", status: "Todo", priority: "None", description: "",
      sessionIds: [], relations: [], labels: [], activity: [{ kind: "change", text: change, at: new Date().toISOString() }] };
    data.plan = { nextIssue: 2, milestones: [], issues: [issue], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    await activate(project.getByRole("tab", { name: "Issues" }));
    await activate(project.getByRole("button", { name: `Open issue ${issue.title}` }));
    const activity = project.getByLabel("Issue activity");
    const markdown = "**Review**\\\n[Details](https://example.org/notes)\n\n1. Check `main`\n2. Ship\n\n" +
      `\`\`\`js\n${"x".repeat(120)}\n\`\`\`\n\n![hidden](https://example.invalid/pixel)`;
    const input = activity.getByLabel("Issue comment");
    const submit = activity.getByRole("button", { name: "Comment", exact: true });
    await activate(input);
    await input.fill("a".repeat(4097));
    await expect(submit).toBeDisabled();
    await expect(activity.getByRole("alert")).toContainText("4,096");
    await input.fill("");
    await input.evaluate((el, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, markdown);
    await expect(input.locator("strong")).toHaveText("Review");
    await expect(input.locator("li code")).toHaveText("main");
    await expect(input.locator("img[src]")).toHaveCount(0);
    await activate(submit);
    await expect(input).toHaveText("");
    await expect(activity.getByText(change, { exact: true })).toBeVisible();
    const comment = activity.locator(".activity-comment");
    await expect(comment.locator("strong")).toHaveText("Review");
    await expect(comment.locator("br")).toHaveCount(1);
    await expect(comment.getByRole("link", { name: "Details" })).toHaveAttribute("rel", "noopener noreferrer");
    await expect(comment.locator("img, script")).toHaveCount(0);
    await expect(comment.locator("ol > li")).toHaveText(["Check main", "Ship"]);
    await expect(comment.locator("li code")).toHaveText("main");
    await expect(comment.locator("li").first()).toHaveCSS("display", "list-item");
    expect(await comment.locator("pre").evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await activity.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const saved = await (await request.get(projectUrl, { headers })).json();
    expect(saved.plan.issues[0].activity.at(-1).text).toBe(markdown);
    await comment.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("activity-markdown.png"), fullPage: true, animations: "disabled" });
  });

  test("issue activity shares sort order across issues and reloads without changing drafts or history", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const activity = [
      { kind: "change", text: "First change", at: "2026-01-01T10:00:01Z" },
      { kind: "change", text: "Second change", at: "2026-01-01T10:00:02Z" },
      { kind: "comment", text: "**Earlier**", at: "2026-01-01T09:59:00Z" },
    ];
    const issue = { id: 1, title: "Sort notes", status: "Todo", priority: "None", description: "",
      sessionIds: [], relations: [], labels: [], activity };
    const other = { ...issue, id: 2, title: "Other notes", activity: activity.slice(0, 2) };
    data.plan = { nextIssue: 3, milestones: [], issues: [issue, other], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    await activate(project.getByRole("tab", { name: "Issues" }));
    await activate(project.getByRole("button", { name: "Open issue Sort notes" }));
    const section = project.getByLabel("Issue activity");
    const sort = section.getByRole("button", { name: "Newest activity first" });
    const rows = section.locator("#issue-entries > li");
    const input = section.getByLabel("Issue comment");
    await expect(rows.first().locator("strong")).toHaveText("Earlier");
    await expect(rows.nth(1).locator("time")).toHaveAttribute("datetime", activity[0].at);
    await input.pressSequentially("**Latest**");
    await activate(sort);
    await expect(sort).toHaveAttribute("aria-pressed", "true");
    await expect(sort).not.toHaveAttribute("title");
    await expect(rows.first().locator("time")).toHaveAttribute("title", /2026/);
    await expect(rows.first().locator("time")).toHaveAttribute("datetime", activity[1].at);
    await expect(rows.nth(1).locator("time")).toHaveCount(0);
    await expect(rows.last().locator("strong")).toHaveText("Earlier");
    await expect(input.locator("strong")).toHaveText("Latest");
    await activate(section.getByRole("button", { name: "Comment", exact: true }));
    await expect(input).toHaveText("");
    await expect(rows.first().locator("strong")).toHaveText("Latest");
    await page.screenshot({ path: info.outputPath("activity-newest.png"), fullPage: true, animations: "disabled" });
    const original = page.url();
    await issueAction(page, "Back to issues");
    await activate(project.getByRole("button", { name: "Open issue Other notes" }));
    await expect(sort).toHaveAttribute("aria-pressed", "true");
    await expect(rows.first()).toContainText("Second change");
    await page.reload();
    await expect(sort).toHaveAttribute("aria-pressed", "true");
    await expect(rows.first()).toContainText("Second change");
    const tab = phone ? undefined : await page.context().newPage();
    if (tab) {
      await tab.goto(original);
      await expect(tab.locator("#issue-entries > li").first()).toContainText("Latest");
    }
    if (phone) await sort.tap(); else await sort.press("Space");
    await expect(rows.first()).toContainText("First change");
    if (tab) {
      await expect(tab.locator("#issue-entries > li").first()).toContainText("Earlier");
      await tab.close();
    }
    await page.goto(original);
    await expect(sort).toHaveAttribute("aria-pressed", "false");
    await expect(rows.last().locator("strong")).toHaveText("Latest");
    const saved = await (await request.get(projectUrl, { headers })).json();
    expect(saved.plan.issues[0].activity.slice(0, 3)).toEqual(activity);
  });

  test("long issue activity scrolls with the issue and keeps the comment editor reachable", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const activity = Array.from({ length: 100 }, (_, i) => ({
      kind: "comment",
      text: i === 0 ? `Checked the preview\n${"A".repeat(240)}` : `Ready for review ${i}`,
      at: new Date(Date.UTC(2026, 0, 1, 10, i)).toISOString(),
    }));
    const labels = phone ? [] : Array.from({ length: 20 }, (_, i) => `Release candidate review ${i}`);
    const issue = { id: 1, title: "Review the preview", status: "Todo", priority: "None", description: "",
      sessionIds: [], relations: [], labels, activity };
    data.plan = { nextIssue: 2, milestones: [], issues: [issue], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    await project.getByRole("tab", { name: "Issues" }).click();
    await project.getByRole("button", { name: `Open issue ${issue.title}` }).click();
    const detail = project.locator("#issue-detail");
    const entries = detail.locator("#issue-entries");
    const input = detail.getByLabel("Issue comment");
    const submit = detail.getByRole("button", { name: "Comment", exact: true });
    await expect(entries.locator("li")).toHaveCount(100);
    await expect(entries.locator("li").first()).toBeInViewport();
    await expect(input).not.toBeInViewport();
    expect(await entries.evaluate(el => el.clientHeight > innerHeight && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
    expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("activity-start.png"), animations: "disabled" });
    const properties = detail.locator(".issue-properties");
    const main = detail.locator(".issue-main");
    if (!phone) {
      const status = detail.locator("#issue-status");
      const initial = await status.boundingBox();
      await entries.locator("li").first().hover();
      await page.mouse.wheel(0, 120);
      await expect.poll(() => main.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      expect(await status.boundingBox()).toEqual(initial);
      const offset = await main.evaluate(el => el.scrollTop);
      await properties.hover();
      await page.mouse.wheel(0, 160);
      await expect.poll(() => properties.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await expect(main).toHaveJSProperty("scrollTop", offset);
    }
    const propertyOffset = await properties.evaluate(el => el.scrollTop);
    const jump = detail.getByRole("button", { name: "Jump to comment" });
    if (phone) await jump.tap(); else await jump.click();
    await expect(properties).toHaveJSProperty("scrollTop", propertyOffset);
    if (phone) await expect(properties).not.toBeInViewport();
    await expect(input).toBeFocused();
    await expect(submit).toBeInViewport({ ratio: 1 });
    await expect(submit).toBeDisabled();
    const bar = detail.locator(".issue-comment");
    const compact = await bar.boundingBox();
    const empty = await input.boundingBox();
    const arrow = await submit.boundingBox();
    expect(compact.height).toBeLessThanOrEqual(50);
    expect(arrow.width).toBe(arrow.height);
    expect(arrow.x).toBeGreaterThan(empty.x + empty.width);
    expect(arrow.y + arrow.height / 2).toBeCloseTo(empty.y + empty.height / 2, 0);
    await expect(submit).toHaveText("");
    await expect(submit.locator(".icon-arrow-up")).toBeVisible();
    await page.screenshot({ path: info.outputPath("comment-empty.png"), animations: "disabled" });
    await input.pressSequentially("**Verified** on desktop");
    await expect(input.locator("strong")).toHaveText("Verified");
    await expect(submit).toBeEnabled();
    await input.press("Enter");
    await input.pressSequentially("and [mobile](https://example.org/phone).");
    await expect(input.getByRole("link", { name: "mobile" })).toHaveAttribute("href", "https://example.org/phone");
    const editor = await input.boundingBox();
    expect(editor.height).toBeGreaterThan(empty.height);
    const send = await submit.boundingBox();
    expect(send.y + send.height).toBeCloseTo(editor.y + editor.height, 0);
    if (!phone) await submit.hover();
    expect((await submit.boundingBox()).width).toBe(arrow.width);
    await page.screenshot({ path: info.outputPath("comment-ready.png"), animations: "disabled" });
    const posting = page.waitForRequest(request => request.url().endsWith("/api/project") && request.method() === "PUT");
    if (phone) {
      const box = await submit.boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height + 6);
    } else await input.press("Control+Enter");
    await expect(input).toHaveText("");
    const payload = (await posting).postDataJSON();
    expect(Object.keys(payload.patch)).toEqual(["append"]);
    expect(payload.patch.append[0].entries).toHaveLength(1);
    expect((await bar.boundingBox()).height).toBe(compact.height);
    await expect(submit).toBeDisabled();
    await expect(entries.locator(".activity-comment")).toHaveCount(101);
    await expect(entries.locator("li").last()).toHaveText(/Verified on desktop\s+and mobile\./, { useInnerText: true });
    await expect(entries.locator("li").last().getByRole("link", { name: "mobile" })).toHaveAttribute("href", "https://example.org/phone");
    await expect(entries.locator("li").last()).toBeInViewport({ ratio: 1 });
    await expect(submit).toBeInViewport({ ratio: 1 });
    await expect(properties).toHaveJSProperty("scrollTop", propertyOffset);
    await expect(entries.locator("li").first()).toContainText("Checked the preview");
    expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("activity-comment.png"), animations: "disabled" });
  });

  test("issue detail fits short descriptions and groups consecutive changes by minute", async ({ page, request }, info) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.route("**/api/updates", route => route.fulfill({
      json: { current: "1.0.0", latest: "1.0.1", phase: "idle", daemons: [], error: null },
    }));
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestone = { id: crypto.randomUUID(), title: "Frontend" };
    const issue = {
      id: 1, title: "UI 优化", description: "调整标题和 Add 按钮之间的间距。",
      status: "In progress", priority: "High", milestoneId: milestone.id, labels: [], sessionIds: [], relations: [],
      activity: ["Created issue", "Changed priority from None to High", "Changed status from Todo to In progress"]
        .map((text, i) => ({ kind: "change", text, at: `2024-12-21T10:28:0${i}Z` })),
    };
    data.plan = { nextIssue: 2, milestones: [milestone], issues: [issue], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    await activate(project.getByRole("tab", { name: "Issues" }));
    const projectHeader = project.locator(".project-header");
    const headerPositions = () => projectHeader.locator(".project-emblem, #project-heading")
      .evaluateAll(nodes => nodes.map(node => {
        const { x, y } = node.getBoundingClientRect();
        return [x, y];
      }));
    const beforeIssue = await headerPositions();
    await activate(project.getByRole("button", { name: `Open issue ${issue.title}` }));
    const dialog = page.locator("#project-issue-dialog");
    await expectWorkspaceEditor(page);
    await expect(projectHeader.locator(".project-emblem")).toBeVisible();
    expect(await headerPositions()).toEqual(beforeIssue);
    if (!phone) {
      const crumb = projectHeader.locator("#project-issue-dialog-title");
      await crumb.hover();
      await expect(crumb).not.toHaveAttribute("title");
      const projectCrumb = projectHeader.locator("#project-heading .project-crumb");
      const issueCrumb = projectHeader.locator("#project-issue-dialog-title .project-crumb");
      const highlight = button => button.evaluate(el => getComputedStyle(el, "::before").backgroundColor);
      for (const button of [projectCrumb, issueCrumb]) {
        const before = await button.boundingBox();
        await button.hover();
        await expect.poll(() => highlight(button)).not.toBe("rgba(0, 0, 0, 0)");
        await expect(page.getByRole("menu")).toBeHidden();
        expect(await button.boundingBox()).toEqual(before);
        const text = await button.locator("span:last-child").last().boundingBox();
        expect(text.x - before.x).toBeGreaterThanOrEqual(6);
        expect(before.x + before.width - text.x - text.width).toBeGreaterThanOrEqual(6);
        await page.screenshot({ path: info.outputPath(button === projectCrumb ? "project-hover.png" : "issue-hover.png"), animations: "disabled" });
      }
      const issueHover = await highlight(issueCrumb);
      await projectCrumb.hover();
      await expect.poll(() => highlight(projectCrumb)).toBe(issueHover);
    }
    await expect(dialog.getByRole("heading", { name: "Activity" })).toBeVisible();
    await expect(dialog.getByLabel("Add sub-issue")).toBeVisible();
    await expect(dialog.getByLabel("Add issue images")).toBeVisible();
    await expect(dialog.getByLabel("Save issue")).toBeHidden();
    await checkLabelSizing(dialog.getByLabel("Issue labels", { exact: true }), activate);
    await activate(dialog.locator("#issue-title"));
    await page.evaluate(() => document.fonts.ready);
    const heading = projectHeader.getByRole("heading", { name: issue.title });
    expect(await heading.locator(".project-crumb > span").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const description = await dialog.getByLabel("Issue description").locator("p").boundingBox();
    const status = await dialog.locator("#issue-status").boundingBox();
    const title = await dialog.locator("#issue-title").boundingBox();
    const agent = dialog.getByRole("region", { name: "Issue agent" });
    const agents = agent.getByRole("heading", { name: "Agent", exact: true });
    await expect(agents).toBeVisible();
    await expect(agents.locator("svg")).toHaveCount(0);
    await expect(agent.getByLabel("Assign session")).toBeInViewport({ ratio: 1 });
    await expect(agent.getByLabel("Start session")).toBeInViewport({ ratio: 1 });
    const label = await agents.boundingBox();
    expect((await agent.getByLabel("Assign session").boundingBox()).y).toBeGreaterThanOrEqual(label.y + label.height);
    const row = await agent.boundingBox();
    expect(row.y + row.height).toBeLessThan(status.y);
    await expect(dialog.getByRole("button", { name: "Properties", exact: true })).toHaveCount(0);
    if (phone) {
      expect(row.y).toBeGreaterThanOrEqual(title.y + title.height);
      expect(status.y).toBeLessThan(description.y);
    } else {
      expect(row.x).toBeGreaterThan(title.x + title.width);
      expect(label.y + label.height / 2).toBeCloseTo(title.y + title.height / 2, 0);
      const properties = await dialog.getByRole("heading", { name: "Properties" }).boundingBox();
      expect(properties.x).toBe(label.x);
      expect(properties.y).toBeGreaterThan(row.y + row.height);
      expect(status.x).toBeGreaterThan(description.x + description.width);
      expect((await dialog.locator(".issue-activity").boundingBox()).x).toBeCloseTo(description.x, 0);
    }
    expect(await dialog.locator("#issue-detail").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.screenshot({ path: info.outputPath("issue-detail.png"), fullPage: true, animations: "disabled" });
    const milestoneField = dialog.locator("#issue-milestone");
    await expect(milestoneField).toHaveText("Frontend");
    await expect(milestoneField).toBeVisible();
    await expect(dialog.locator("#issue-due-date")).toBeVisible();
    const addChild = dialog.getByLabel("Add sub-issue", { exact: true });
    const chipStyle = el => {
      const { backgroundColor, border, borderRadius, height } = getComputedStyle(el);
      return { backgroundColor, border, borderRadius, height };
    };
    const chip = await dialog.locator("#issue-status").evaluate(chipStyle);
    for (const control of [milestoneField, addChild, dialog.getByLabel("Add issue images"), dialog.getByLabel("Start session")]) {
      expect(await control.evaluate(chipStyle)).toEqual(chip);
    }
    if (!phone) {
      const idle = await addChild.boundingBox();
      await addChild.hover();
      await expect(addChild).not.toHaveCSS("background-color", chip.backgroundColor);
      expect(await addChild.boundingBox()).toEqual(idle);
    }
    await activate(addChild);
    const child = dialog.getByRole("region", { name: "New sub-issue" });
    await expect(child.getByLabel("Sub-issue title")).toBeFocused();
    await expect(child.getByLabel("Issue milestone")).toBeDisabled();
    if (!phone) await child.getByLabel("Sub-issue title").hover();
    await expect(addChild).not.toHaveCSS("background-color", chip.backgroundColor);
    await expect(child.locator("#sub-issue-status")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(child.locator("#sub-issue-status")).toHaveCSS("box-shadow", "none");
    await expect(child).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await page.screenshot({ path: info.outputPath("inline-sub-issue-light.png"), animations: "disabled" });
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(dialog.getByLabel("Issue title", { exact: true })).toHaveValue(issue.title);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await child.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("inline-sub-issue.png"), animations: "disabled" });
    await checkLabelSizing(child.getByLabel("Sub-issue labels"), activate);
    await child.getByLabel("Sub-issue title").fill("Keep this draft");
    await activate(child.getByRole("button", { name: "Cancel" }));
    const discard = page.getByRole("dialog", { name: "Discard unsaved edits?" });
    await expect(discard.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(discard).toBeHidden();
    await expect(child.getByLabel("Sub-issue title")).toBeFocused();
    await expect(child.getByLabel("Sub-issue title")).toHaveValue("Keep this draft");
    await page.keyboard.press("Escape");
    await activate(discard.getByRole("button", { name: "Discard" }));
    await expect(child).toBeHidden();
    await expect(addChild).toBeFocused();
    await page.emulateMedia({ colorScheme: "light" });
    await expect(dialog.locator(".issue-activity li span")).toHaveText(issue.activity.map(entry => entry.text));
    await expect(dialog.locator(".issue-activity time")).toHaveCount(1);
    const headerStatus = projectHeader.getByRole("button", { name: `Status of ${issue.title}` });
    await expect(headerStatus.locator(".issue-symbol")).toHaveAttribute("data-status", "In progress");
    if (!phone) {
      await headerStatus.hover();
      const icon = await headerStatus.boundingBox();
      const highlight = await headerStatus.evaluate(el => {
        const style = getComputedStyle(el, "::before");
        return [parseFloat(style.width), parseFloat(style.height)];
      });
      expect(highlight[0]).toEqual(highlight[1]);
      expect(highlight[0]).toBeLessThan(icon.width);
      expect(icon.width).toBeGreaterThanOrEqual(28);
      const summary = await heading.boundingBox();
      expect(summary.x).toBeCloseTo(icon.x + icon.width, 0);
    }
    await activate(headerStatus.locator(".issue-symbol"));
    const statusMenu = page.getByRole("listbox", { name: `Status of ${issue.title}` });
    await expect(statusMenu).toBeVisible();
    await page.screenshot({ path: info.outputPath("header-status.png"), fullPage: true, animations: "disabled" });
    await activate(statusMenu.getByRole("option", { name: "In review" }));
    await expect(dialog.locator("#issue-status")).toHaveAttribute("data-value", "In review");
    await expect(headerStatus.locator(".issue-symbol")).toHaveAttribute("data-status", "In review");
    await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).plan.issues[0].status).toBe("In review");
    const picker = page.waitForEvent("filechooser");
    await activate(dialog.getByLabel("Add issue images"));
    expect((await picker).isMultiple()).toBe(true);
    const body = dialog.getByLabel("Issue description");
    await activate(body);
    await expect(body).toBeFocused();
    await body.fill("New description");
    await body.press("End");
    await body.press("Enter");
    await body.pressSequentially("## Plan");
    await body.press("Enter");
    await body.pressSequentially("- **Ship** today");
    await expect(body.locator("h2")).toHaveText("Plan");
    await expect(body.locator("li strong")).toHaveText("Ship");
    await expect(body.locator("li")).toHaveText("Ship today");
    await expect(body).toHaveCSS("font-size", phone ? "16px" : "15px");
    await expect(body).toHaveCSS("font-weight", "450");
    await expect(body).toHaveCSS("font-family", await projectHeader.evaluate(el => getComputedStyle(el).fontFamily));
    await expect(dialog.locator("#issue-title")).toHaveCSS("font-weight", "600");
    if (!phone) await expect(dialog.locator("#issue-title")).toHaveCSS("font-size", "24px");
    if (!phone) {
      const editor = await body.elementHandle();
      const title = dialog.getByLabel("Issue title");
      await title.fill("Unsaved title");
      const settings = page.getByRole("button", { name: "Settings", exact: true });
      await expect(settings).toContainText("Update");
      await dialog.getByLabel("Issue comment").fill("Unposted comment");
      page.once("dialog", prompt => prompt.dismiss());
      await settings.click();
      await issueAction(page, "Back to issues");
      await expect(dialog.getByRole("alert")).toContainText("Discard unsaved edits?");
      await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog.getByLabel("Issue comment")).toHaveText("Unposted comment");
      await dialog.getByLabel("Issue comment").fill("");
      await page.getByRole("button", { name: "Collapse sidebar" }).click();
      await expectWorkspaceEditor(page);
      await page.locator("#sidebar-trigger").click();
      await expectWorkspaceEditor(page);
      await expect(title).toHaveValue("Unsaved title");
      await expect(body.locator("li strong")).toHaveText("Ship");
      await dialog.locator("#issue-status").click();
      await expect(page.getByRole("option", { name: "Todo" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("option", { name: "Todo" })).toBeHidden();
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("full-issue.png"), animations: "disabled" });
      expect(await editor.evaluate(el => el.isConnected)).toBe(true);
      await expect(title).toHaveValue("Unsaved title");
    }
    await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).plan.issues[0].description)
      .toContain("**Ship** today");
    await expect(dialog.locator(".issue-activity time")).toHaveCount(2);
    await page.reload();
    await expect(body.locator("li strong")).toHaveText("Ship");
    if (!phone) {
      await issueAction(page, "Back to issues");
      await project.getByLabel("Open issue Unsaved title").click();
      await expectWorkspaceEditor(page);
      await page.locator("#workspace-menu-toggle").click();
      await expect(page.locator("#settings-page")).toBeVisible();
    }
  });

  test("project links open directly and updates render safe Markdown without changing the source", async ({ page, request, context }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const url = "https://example.invalid/review/32";
    const link = `[PR #32](${url})`;
    const blocked = "[Blocked](https://user@example.invalid/)";
    data.description = `**Session notes**\n\n${link} is open. ${blocked}`;
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    await context.route(url, route => route.fulfill({ contentType: "text/html", body: "Review" }));
    const project = await openProject(page);
    async function follow(scope) {
      const anchor = scope.getByRole("link", { name: "PR #32" });
      await expect(anchor).toHaveAttribute("rel", "noopener noreferrer");
      const opened = context.waitForEvent("page");
      if (phone) await anchor.tap();
      else await anchor.click();
      const tab = await opened;
      await expect(tab).toHaveURL(url);
      expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([null, ""]);
      await tab.close();
    }
    const description = project.locator(".project-description");
    await expect(description.getByRole("link")).toHaveCount(1);
    if (!phone) {
      const box = await description.getByRole("link").boundingBox();
      const y = box.y + box.height / 2;
      await page.mouse.move(box.x + 1, y);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 1, y, { steps: 5 });
      await page.mouse.up();
      expect(await page.evaluate(() => window.getSelection().toString())).toBe("PR #32");
      expect(context.pages()).toHaveLength(1);
      await page.keyboard.press("ArrowRight");
    }
    await follow(description);
    await project.getByRole("tab", { name: "Activity" }).click();
    await project.getByLabel("New update").click();
    const markdown = `**Dec 21** · ${link}\n\n- Reviewed \`main\`\n- ${blocked}\n\n![hidden](https://example.invalid/pixel)\n<script>bad()</script>`;
    await page.getByLabel("Update text").fill(markdown);
    await page.getByLabel("Save update").click();
    const update = project.getByRole("tabpanel").locator(".plan-update");
    await expect(update.locator("strong")).toHaveText("Dec 21");
    await expect(update.locator("li")).toHaveCount(2);
    await expect(update.locator("code")).toHaveText("main");
    await expect(update.locator("img, script")).toHaveCount(0);
    await expect(update.getByRole("link")).toHaveCount(1);
    await follow(update);
    await project.getByRole("tab", { name: "Overview" }).click();
    await expect(update.locator("strong")).toHaveText("Dec 21");
    await page.screenshot({ path: info.outputPath("update-markdown.png"), fullPage: true, animations: "disabled" });
    await update.getByLabel("Edit update").click();
    await expect(page.getByLabel("Update text")).toHaveValue(markdown);
    const saved = await (await request.get(projectUrl, { headers })).json();
    expect(saved.description).toBe(data.description);
  });

  test("updates keep the Activity action inline and the Overview action at the card edge", async ({ page }, info) => {
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    const action = project.getByRole("button", { name: "New update" });
    async function checkHeading(heading) {
      const title = project.getByRole("heading", { name: heading, exact: true });
      await expect(title).toBeVisible();
      const label = await title.boundingBox();
      const hit = await action.boundingBox();
      expect(hit.x - label.x - label.width).toBeGreaterThan(2);
      expect(hit.y + hit.height / 2).toBeCloseTo(label.y + label.height / 2, 0);
      if (heading === "Updates") expect(hit.x - label.x - label.width).toBeLessThan(8);
      else {
        const card = await project.locator(".latest-update").boundingBox();
        expect(card.x + card.width - hit.x - hit.width).toBeLessThan(16);
      }
      await page.screenshot({ path: info.outputPath(`${heading}.png`), fullPage: true, animations: "disabled" });
    }
    await activate(project.getByRole("tab", { name: "Activity" }));
    await page.evaluate(() => document.fonts.ready);
    await checkHeading("Updates");
    await activate(action);
    await page.getByLabel("Update text").fill("Ready for review");
    await activate(page.getByLabel("Save update"));
    await activate(project.getByRole("tab", { name: "Overview" }));
    await checkHeading("Latest update");
  });

  test("one insights panel shares edits, state and milestone navigation across project tabs", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestone = { id: crypto.randomUUID(), title: "开发第一版" };
    data.status = "In progress";
    data.plan = { nextIssue: 2, milestones: [milestone], resources: [], health: "On track", targetDate: "2027-12-21",
      updates: [{ id: crypto.randomUUID(), at: new Date().toISOString(), health: "On track", text: "Ready for review" }],
      issues: [{ id: 1, title: "Release", status: "Done", milestoneId: milestone.id, priority: "High",
        description: "", labels: [], sessionIds: [], relations: [], activity: [] }] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const priority = project.locator("#project-priority");
    await priority.click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await expect(priority).toHaveText("High");
    await page.evaluate(() => document.fonts.ready);
    const chips = await project.locator(".project-chips :is(.select-control-trigger, .project-due)").evaluateAll(nodes =>
      nodes.map(node => ({ y: node.getBoundingClientRect().y, height: node.offsetHeight, clipped: node.scrollWidth > node.clientWidth })));
    expect(chips).toHaveLength(4);
    const tabHeight = (await project.getByRole("tab", { name: "Overview" }).boundingBox()).height;
    expect(chips.every(chip => chip.height === tabHeight && !chip.clipped)).toBe(true);
    const panel = project.locator(".project-insights");
    const toggle = project.getByRole("button", { name: "Project insights" });
    const toggleTop = (await toggle.boundingBox()).y;
    const tabs = await project.locator(".project-tabs").boundingBox();
    expect(toggleTop).toBeLessThan(tabs.y + tabs.height);
    await page.screenshot({ path: info.outputPath("overview-chips.png"), animations: "disabled" });
    if (phone) {
      await expect(panel).toBeHidden();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(chips[0].y).toEqual(chips[1].y);
      expect(chips[2].y).toEqual(chips[3].y);
      expect(chips[2].y).toBeGreaterThan(chips[0].y);
      expect(await project.locator(".project-scroll").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      await toggle.tap();
    } else {
      const card = await project.locator(".latest-update").boundingBox();
      expect((await panel.boundingBox()).x).toBeGreaterThan(card.x + card.width);
      await toggle.click();
      await expect(panel).toBeHidden();
      expect((await project.locator(".latest-update").boundingBox()).width).toBeGreaterThan(card.width);
      await project.getByRole("tab", { name: "Activity" }).click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await toggle.click();
      await project.getByRole("tab", { name: "Overview" }).click();
    }
    await expect(panel.getByRole("button", { name: /Project priority/ })).toHaveText("High");
    const fields = panel.locator(".issue-project-properties :is(.select-control-trigger, .project-due)");
    const rows = await fields.evaluateAll(elements => elements.map(el => {
      const style = getComputedStyle(el);
      return { icon: el.querySelector("svg").getBoundingClientRect().x, border: style.borderWidth, fill: style.backgroundColor };
    }));
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row).toEqual({ icon: rows[0].icon, border: "0px", fill: "rgba(0, 0, 0, 0)" });
    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: info.outputPath("project-properties.png"), animations: "disabled" });
    await panel.getByRole("button", { name: /Project status/ }).click();
    await page.getByRole("option", { name: "Completed" }).click();
    await expect(project.locator("#project-status")).toHaveText("Completed");
    await expect(panel.locator("dd")).toHaveText(["1", "0", "1"]);
    const progress = panel.getByLabel("Toggle progress");
    const original = await progress.elementHandle();
    await progress.click();
    const filter = panel.getByLabel("Filter by 开发第一版");
    for (const from of ["Overview", "Activity"]) {
      await project.getByRole("tab", { name: from }).click();
      await expect(filter).toHaveAttribute("aria-pressed", "false");
      await filter.click();
      await expect(project.getByRole("tab", { name: "Issues" })).toHaveAttribute("aria-selected", "true");
      expect((await toggle.boundingBox()).y).toBe(toggleTop);
      await expect(project.locator(".issue-name")).toHaveText("Release");
      if (phone) {
        await expect(panel).toBeHidden();
        await toggle.tap();
      }
      await expect(filter).toHaveAttribute("aria-pressed", "true");
      await expect(progress).toHaveAttribute("aria-expanded", "false");
      expect(await original.evaluate(el => el.isConnected)).toBe(true);
    }
  });

  test("issue labels allow project suggestions and new comma-separated values", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    data.plan = { nextIssue: 2, milestones: [], resources: [], updates: [], issues: [
      { id: 1, title: "Existing", status: "Todo", priority: "None", description: "",
        labels: ["Frontend", "Backend", "Design"], sessionIds: [], relations: [], activity: [] },
    ] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    await activate(project.getByRole("tab", { name: "Issues" }));
    await activate(project.getByLabel("New issue", { exact: true }));
    const dialog = page.locator("#project-issue-dialog");
    const input = dialog.getByRole("combobox", { name: "Issue labels" });
    const options = page.getByRole("option");
    await dialog.getByLabel("Issue title").fill("Check labels");
    await activate(input);
    await expect(input).not.toHaveAttribute("list");
    await expect(input).toHaveAttribute("autocomplete", "off");
    await expect(options).toHaveText(["Backend", "Design", "Frontend"]);
    await expectMenuSpacing(options);
    await page.screenshot({ fullPage: true, path: info.outputPath("label-choices.png"), animations: "disabled" });
    await input.fill("发布, end");
    await expect(options).toHaveText(["Backend", "Frontend"]);
    await activate(options.last());
    await expect(input).toHaveValue("");
    await expect(dialog.getByLabel("Remove label 发布")).toBeVisible();
    await expect(dialog.getByLabel("Remove label Frontend")).toBeVisible();
    await activate(input);
    await expect(options).toHaveText(["Backend", "Design"]);
    await input.fill("des");
    await input.press("ArrowDown");
    await input.press("Enter");
    await expect(dialog.getByLabel("Remove label Design")).toBeVisible();
    await input.fill("New label");
    await input.press("Enter");
    await expect(dialog.getByLabel("Remove label New label")).toBeVisible();
    await activate(dialog.getByRole("button", { name: "Create issue", exact: true }));
    await expect(dialog.locator("#issue-detail #issue-title")).toHaveValue("Check labels");
    await activate(input);
    await expect(options).toHaveText(["Backend"]);
    await input.fill("ba");
    await activate(options.first());
    await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).plan.issues[1]?.labels)
      .toEqual(["发布", "Frontend", "Design", "New label", "Backend"]);
  });

  test("new issue pickers keep optional properties compact and persist both dependency directions", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const milestone = { id: crypto.randomUUID(), title: "First release" };
    data.plan = { nextIssue: 4, milestones: [milestone], resources: [], updates: [],
      issues: ["Design", "Publish", "Roadmap for the next release with a very long title to truncate"].map((title, index) => ({
        id: index + 1, title, status: "Todo", priority: "None", description: "", labels: [], sessionIds: [], relations: [], activity: [],
      })) };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    await activate(project.getByLabel("New issue"));
    const dialog = page.locator("#project-issue-dialog");
    const button = name => dialog.getByRole("button", { name, exact: true });
    await dialog.getByLabel("Issue title").fill("Build");
    await checkLabelSizing(dialog.getByLabel("Issue labels"), activate);
    await activate(dialog.locator("#issue-milestone"));
    const search = dialog.getByRole("combobox", { name: /^Search/ });
    if (phone) await expect(search).not.toBeFocused();
    await expect(dialog.getByRole("option", { name: "No milestone" }).locator(".milestone-mark")).toBeVisible();
    await expect(dialog.getByRole("option", { name: "First release" }).locator(".milestone-mark")).toBeVisible();
    await expectMenuSpacing(dialog.getByRole("option"));
    await search.press("Escape");
    await expect(search).toBeHidden();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await activate(dialog.locator("#issue-milestone"));
    await search.fill("release");
    await search.press("ArrowDown");
    await search.press("Enter");
    await expect(dialog.locator("#issue-milestone")).toHaveText("First release");
    await activate(dialog.locator("#issue-milestone"));
    await expect(dialog.getByRole("option", { name: "First release" }).locator(".icon-check")).toBeVisible();
    await search.press("Escape");
    const parent = button("Parent issue");
    await expect(parent).toBeVisible();
    expect(await dialog.getByLabel("Issue labels").evaluate(input => {
      const chips = input.closest(".issue-chips");
      const parent = chips.querySelector("#issue-parent");
      const more = chips.querySelector('button[aria-label="More properties"]');
      return !!(parent.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING) && chips.lastElementChild === more;
    })).toBe(true);
    await activate(parent);
    await expect(search).toHaveAccessibleName("Search parent issues");
    await search.fill("Roadmap");
    const option = dialog.getByRole("option", { name: /^Roadmap/ });
    const text = option.locator(".select-icon-label > span");
    await expect(text).toHaveCSS("text-overflow", "ellipsis");
    expect(await text.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await search.fill(await option.getAttribute("title"));
    await expect(option).toBeVisible();
    await page.screenshot({ path: info.outputPath("issue-picker.png"), animations: "disabled" });
    await activate(option);
    for (const [type, title] of [["Blocked by", "Design"], ["Blocks", "Publish"]]) {
      const before = await dialog.boundingBox();
      await activate(button("More properties"));
      await expect(button(type)).toBeVisible();
      await expect(dialog.locator(".picker-popup").getByRole("button", { name: "Parent issue" })).toHaveCount(0);
      expect(await dialog.boundingBox()).toEqual(before);
      await expectMenuSpacing(dialog.locator(".picker-popup .context-item"));
      await expect(dialog.getByLabel("Due date")).not.toBeFocused();
      await activate(button(type));
      await expect(search).toBeVisible();
      if (phone) await expect(search).not.toBeFocused();
      else await expect(search).toBeFocused();
      await search.fill(title);
      const option = dialog.getByRole("option", { name: new RegExp(`^${title}`) });
      await expect(option.locator(".issue-symbol")).toHaveAttribute("data-status", "Todo");
      await activate(option);
    }
    await activate(dialog.locator("#issue-parent"));
    await activate(dialog.getByRole("option", { name: "None", exact: true }));
    await expect(parent).toHaveText("Parent issue");
    await page.route("**/api/project", async route => {
      const concurrent = await (await request.get(projectUrl, { headers })).json();
      concurrent.plan.issues.push({ ...concurrent.plan.issues[0], id: concurrent.plan.nextIssue++, title: "Concurrent" });
      expect((await request.put("/api/project", { headers, data: concurrent })).ok()).toBe(true);
      await route.continue();
    }, { times: 1 });
    await activate(button("Create issue"));
    await expect(page).toHaveURL(/\/i\/5$/);
    await expect(page.locator("#issue-detail #issue-title")).toHaveValue("Build");
    await expect(page.getByText(/project changed elsewhere/i)).toHaveCount(0);
    await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
    const { plan } = await (await request.get(projectUrl, { headers })).json();
    expect(plan.issues[3].title).toBe("Concurrent");
    expect(plan.issues[4]).toMatchObject({ title: "Build", milestoneId: milestone.id, relations: [{ type: "Blocked by", issueId: 1 }] });
    expect(plan.issues[4].parentId).toBeUndefined();
    expect(plan.issues[1].relations).toEqual([{ type: "Blocked by", issueId: 5 }]);
  });

  test("creation dialogs keep the overview in place and protect unfinished edits", async ({ page }, info) => {
    const project = await openProject(page);
    const activate = async name => {
      const button = page.getByRole("button", { name, exact: true });
      if (phone) await button.tap();
      else await button.click();
    };
    await page.evaluate(() => document.fonts.ready);
    const tabs = project.getByRole("tab");
    await expect(tabs).toHaveText(["Overview", "Activity", "Issues"]);
    expect(await tabs.evaluateAll(items => items.every(item =>
      item.clientWidth >= item.scrollWidth && item.offsetTop === items[0].offsetTop))).toBe(true);
    await page.screenshot({ path: info.outputPath("overview.png"), animations: "disabled" });
    const milestoneSave = Promise.withResolvers();
    await page.route("**/api/project", async route => { await milestoneSave.promise; await route.continue(); }, { times: 1 });
    await activate("New milestone");
    const backdrop = page.locator(".dialog-backdrop");
    await expect(backdrop).toBeHidden();
    await page.getByLabel("Milestone title").fill("Beta");
    await activate("Close Milestone");
    const row = project.locator(".session-card").first();
    const before = await row.boundingBox();
    await project.getByRole("tab", { name: "Issues" }).click();
    await activate("New issue");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Issue title")).toBeFocused();
    await expect(backdrop).toBeVisible();
    const [projectSelect, title] = await dialog.evaluate(el =>
      ["#issue-project", "#issue-title"].map(selector => el.querySelector(selector).getBoundingClientRect().toJSON()));
    expect(projectSelect.bottom).toBeLessThanOrEqual(title.top);
    expect(projectSelect.left).toBe(title.left);
    if (phone) await expectEditor(page, dialog);
    else {
      const box = await dialog.boundingBox();
      expect(box.x + box.width / 2).toBeCloseTo(width / 2, 0);
      expect(box.height).toBeLessThan(360);
    }
    if (phone) {
      await expect(dialog.getByLabel("Issue title")).toHaveCSS("font-size", "22px");
      await expect(dialog.getByLabel("Issue labels")).toHaveCSS("font-size", "16px");
    }
    await expect(project.locator(".project-overview .plan-milestone")).toHaveAttribute("aria-busy", "true");
    await expect(dialog.getByLabel("Issue title")).toBeEditable();
    await dialog.getByLabel("Issue title").fill("Preview release");
    await expect(dialog.getByRole("button", { name: "Create issue" })).toBeDisabled();
    milestoneSave.resolve();
    await expect(dialog.getByRole("button", { name: "Create issue" })).toBeEnabled();
    await page.screenshot({ path: info.outputPath("new-issue.png"), animations: "disabled" });
    await expect(row).toBeHidden();
    await activate("More properties");
    await toggleDate(dialog.getByLabel("Due date"));
    await dialog.getByLabel("Due date").fill("2027-06-10");
    await dialog.locator("#issue-status").click();
    await page.getByRole("option", { name: "In progress" }).click();
    await expect(dialog.locator(".select-control-content")).toHaveCount(0);
    const editor = page.locator("#project-issue-dialog");
    const beforeClose = await editor.boundingBox();
    await page.keyboard.press("Escape");
    const discard = page.getByRole("dialog", { name: "Discard unsaved edits?" });
    await expect(discard.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expect(discard.getByRole("button")).toHaveCount(2);
    await page.screenshot({ path: info.outputPath("discard-issue.png"), animations: "disabled" });
    expect(await editor.boundingBox()).toEqual(beforeClose);
    const box = await discard.boundingBox();
    expect(box.x + box.width / 2).toBeCloseTo(width / 2, 0);
    expect(box.y + box.height / 2).toBeCloseTo(page.viewportSize().height / 2, 0);
    await activate("Cancel");
    await expect(discard).toBeHidden();
    await expect(dialog.getByLabel("Issue title")).toBeFocused();
    await expect(dialog.getByLabel("Issue title")).toHaveValue("Preview release");
    await page.keyboard.press("Escape");
    await expect(discard).toBeVisible();
    const x = beforeClose.x + 12, y = beforeClose.y + 12;
    if (phone) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    await expect(discard).toBeHidden();
    await expect(dialog.getByLabel("Issue title")).toBeFocused();
    await expect(dialog.getByLabel("Due date")).toHaveValue("2027-06-10");
    await activate("Close New issue");
    await activate("Discard");
    await expect(dialog).toHaveCount(0);
    await project.getByRole("tab", { name: "Activity" }).click();
    await activate("New update");
    await expect(dialog.getByLabel("Update text")).toBeFocused();
    await page.screenshot({ path: info.outputPath("new-update.png"), animations: "disabled" });
    await expect(row).toBeHidden();
    await dialog.getByLabel("Update text").fill("Pending");
    await page.keyboard.press("Escape");
    await activate("Discard update");
    await expect(dialog).toHaveCount(0);
    await project.getByRole("tab", { name: "Overview" }).click();
    await expect(project.getByLabel("Edit milestone Beta")).toBeVisible();
    expect(await row.boundingBox()).toEqual(before);
  });

  test("milestone editor saves changes inline and restores focus on close", async ({ page, request }, info) => {
    const project = await openProject(page);
    const button = name => page.getByRole("button", { name, exact: true });
    const activate = name => phone ? button(name).tap() : button(name).click();
    const positions = () => Promise.all(["New milestone", "Toggle sessions"].map(async name => (await button(name).boundingBox()).y));
    const dialog = page.locator("#project-milestone-dialog");
    const title = dialog.getByLabel("Milestone title");
    const description = dialog.getByLabel("Milestone description");
    const read = async () => (await (await request.get(projectUrl, { headers })).json()).plan?.milestones[0];
    await page.evaluate(() => document.fonts.ready);
    const before = await positions();
    await activate("New milestone");
    await expect(title).toBeFocused();
    await expect(title).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(dialog).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(project.locator(".milestone-list > #project-milestone-dialog")).toBeVisible();
    await expect(page.locator(".dialog-backdrop")).toBeHidden();
    await expect(description).toBeVisible();
    await expect(button("Save milestone")).toHaveCount(0);
    expect((await title.boundingBox()).width).toBeGreaterThan(100);
    await page.screenshot({ path: info.outputPath("quick-entry.png"), animations: "disabled", fullPage: true });
    await title.press("Escape");
    await expect(button("New milestone")).toBeFocused();
    expect(await positions()).toEqual(before);
    await activate("New milestone");
    await title.fill("Beta");
    const row = await title.boundingBox();
    await expect.poll(read).toMatchObject({ title: "Beta" });
    await expect(title).toBeFocused();
    expect(await title.boundingBox()).toEqual(row);
    expect((await description.boundingBox()).x).toBe(row.x);
    if (phone) await description.tap();
    else await description.click();
    await expect(description).toBeFocused();
    if (phone) await expect(description).toHaveCSS("font-size", "16px");
    await description.pressSequentially("Invite the **preview** group");
    await expect.poll(read).toMatchObject({ description: "Invite the **preview** group" });
    await title.fill("Release");
    await title.press("Enter");
    await expect.poll(read).toMatchObject({ title: "Release" });
    await dialog.getByLabel("Milestone target date").fill("2027-06-10");
    await expect.poll(read).toMatchObject({ targetDate: "2027-06-10" });
    await toggleDate(dialog.getByLabel("Milestone target date"));
    await page.reload();
    await expect(project.locator(".project-overview .plan-milestone time")).toHaveAttribute("datetime", "2027-06-10");
    await expect(title).toHaveValue("Release");
    await activate("Close Milestone");
    await activate("Edit milestone Release");
    await expect(description.locator("strong")).toHaveText("preview");
    await expect(dialog.locator(".project-due span")).toBeVisible();
    expect((await title.boundingBox()).width).toBeGreaterThan(100);
    await page.screenshot({ path: info.outputPath("edit.png"), animations: "disabled", fullPage: true });
    expect(await project.locator(".project-scroll").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await activate("Delete milestone");
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await activate("Cancel");
    await expect(title).toHaveValue("Release");
    await activate("Delete milestone");
    await activate("Confirm delete milestone");
    await expect.poll(read).toBeUndefined();
  });
});

test("milestone typing during a slow save keeps the latest value without overwriting remote edits", async ({ page, request }) => {
  const project = await openProject(page);
  const title = page.getByLabel("Milestone title");
  const read = async () => (await request.get(projectUrl, { headers })).json();
  const held = Promise.withResolvers();
  await page.route("**/api/project", async route => { await held.promise; await route.continue(); }, { times: 1 });
  await project.getByLabel("New milestone").click();
  await title.fill("First");
  await expect(project.locator(".project-overview .plan-milestone")).toHaveAttribute("aria-busy", "true");
  await title.fill("Latest");
  await title.press("Enter");
  held.resolve();
  await expect.poll(async () => (await read()).plan?.milestones[0]?.title).toBe("Latest");
  const data = await read();
  data.plan.milestones[0].title = "External";
  await title.fill("My draft");
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  await expect(page.getByRole("alert")).toContainText("changed elsewhere");
  await expect(title).toHaveValue("My draft");
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(title).toHaveValue("External");
  const leaving = Promise.withResolvers();
  await page.route("**/api/project", async route => { await leaving.promise; await route.continue(); }, { times: 1 });
  await title.fill("Saving");
  await expect(project.locator(".project-overview .plan-milestone")).toHaveAttribute("aria-busy", "true");
  await title.fill("Before navigating");
  await page.getByLabel("Close Milestone").click();
  await page.locator('#session-list [data-project="/workspace/docs"] .project-open').click();
  await expect(title).toHaveCount(0);
  leaving.resolve();
  await expect.poll(async () => (await read()).plan.milestones[0].title).toBe("Before navigating");
  await expect(project.locator("#project-status")).toBeVisible();
});

test("overview keeps project dates and links editable alongside documents", async ({ page }, info) => {
  const project = await openProject(page);
  const date = project.getByLabel("Project target date");
  await date.fill("2027-06-10");
  await project.getByLabel("Add resource").click();
  await page.getByRole("menuitem", { name: "Link…" }).click();
  const dialog = page.locator("#project-link-dialog");
  await dialog.getByLabel("Link title").fill("Design");
  await dialog.getByLabel("Link URL").fill("https://example.org/design");
  await expect(dialog.getByLabel("Link URL")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await dialog.getByLabel("Save link").click();
  await expect(project.getByRole("link", { name: "Design" })).toHaveAttribute("href", "https://example.org/design");
  await expect(project.getByLabel("Add resource")).toBeFocused();
  await page.reload();
  await expect(date).toHaveValue("2027-06-10");
  await expect(project.getByLabel("Add resource")).toBeVisible();
  await page.screenshot({ path: info.outputPath("overview.png"), animations: "disabled" });
  await project.getByLabel("Edit link Design").click();
  await dialog.getByLabel("Link title").press("Escape");
  await expect(project.getByRole("link", { name: "Design" })).toBeVisible();
  await date.fill("");
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  await page.reload();
  await expect(date).toHaveValue("");
});

test("planning retains failed edits, counts inherited work once and generates an editable update", async ({ page, request }, info) => {
  const project = await openProject(page);
  const button = name => page.getByRole("button", { name, exact: true });
  const saved = () => expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  await button("New milestone").click();
  await page.route("**/api/project", route => route.fulfill({ status: 503, json: { code: "storage_unavailable" } }), { times: 1 });
  await page.getByLabel("Milestone title").fill("Release");
  await page.getByLabel("Milestone target date").fill("2027-06-10");
  await expect(page.locator("#toast")).toContainText("storage");
  await expect(page.getByLabel("Milestone title")).toHaveValue("Release");
  await button("Retry").click();
  await button("Close Milestone").click();
  await expect(button("New milestone")).toBeEnabled();
  await button("View issues for Release").click();
  await expect(project.getByRole("tab", { name: "Issues" })).toHaveAttribute("aria-selected", "true");
  await expect(button("Filter by Release")).toHaveAttribute("aria-pressed", "true");
  await button("New issue").click();
  const dialog = page.locator("#project-issue-dialog");
  await expect(dialog.getByLabel("Issue milestone")).toHaveText("Release");
  await dialog.getByLabel("Issue title").fill("Rollout");
  await dialog.getByLabel("Issue labels").fill("release, api");
  await dialog.getByRole("button", { name: "Create issue" }).click();
  await expect(dialog.locator("#issue-detail #issue-title")).toHaveValue("Rollout");
  await expect(dialog.getByLabel("Remove label release")).toBeVisible();
  await dialog.getByLabel("Issue comment").fill("Unposted parent comment");
  await button("Add sub-issue").click();
  const child = dialog.getByRole("region", { name: "New sub-issue" });
  await expect(child.getByLabel("Parent issue")).toHaveText("Rollout");
  await expect(child.getByLabel("Issue milestone")).toHaveText("Release");
  await expect(child.getByLabel("Issue milestone")).toBeDisabled();
  await expect(child.getByLabel("Issue milestone").locator(".milestone-mark")).toBeVisible();
  await child.getByLabel("Sub-issue title").fill("Smoke test");
  await child.getByLabel("Sub-issue description").pressSequentially("**Review**");
  await child.locator("#sub-issue-priority").click();
  await page.getByRole("option", { name: "High", exact: true }).click();
  await child.getByLabel("Sub-issue labels").fill("QA");
  await child.getByRole("button", { name: "Create", exact: true }).click();
  await saved();
  await expect(child).toBeHidden();
  await expect(button("Open issue Smoke test")).toBeVisible();
  await expect(dialog.getByLabel("Issue comment")).toHaveText("Unposted parent comment");
  await dialog.getByLabel("Issue comment").fill("");
  await issueAction(page, "Back to issues");
  await project.getByRole("tab", { name: "Overview" }).click();
  await expect(project.locator(".plan-milestone-progress")).toHaveText("1 issue · 0%");
  await button("View issues for Release").click();
  await project.locator("#issue-status-2").click();
  await page.getByRole("option", { name: "Done", exact: true }).click();
  await saved();
  await project.getByRole("tab", { name: "Overview" }).click();
  await expect(project.locator(".plan-milestone-progress")).toHaveText("1 issue · 100%");
  await project.getByRole("tab", { name: "Activity" }).click();
  await button("New update").click();
  const update = page.locator("#project-update-dialog");
  await update.getByRole("button", { name: "Generate draft" }).click();
  const text = update.getByLabel("Update text");
  await expect(text).toHaveValue(/Done.*Smoke test/);
  await text.fill("Smoke test passed. Review rollout.");
  await update.locator("#update-health").click();
  await page.getByRole("option", { name: "On track", exact: true }).click();
  await update.getByLabel("Save update").click();
  await saved();
  await page.reload();
  await expect(project.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await project.getByRole("tab", { name: "Overview" }).click();
  await expect(project.locator("#project-health")).toHaveText("On track");
  await expect(project.getByRole("tabpanel").locator(".plan-update p")).toHaveText("Smoke test passed. Review rollout.");
  await expect(project.locator(".issue-row")).toHaveCount(0);
  const data = await (await request.get(projectUrl, { headers })).json();
  expect(data.plan.issues).toMatchObject([{ labels: ["release", "api"], status: "Todo" },
    { parentId: 1, status: "Done", priority: "High", description: "**Review**", labels: ["QA"] }]);
  await page.screenshot({ path: info.outputPath("project-plan.png"), animations: "disabled" });
  await button("New update").click();
  await text.fill("Rollout complete.");
  await update.getByLabel("Save update").click();
  await saved();
  await expect(project.locator(".latest-update p")).toHaveText(["Rollout complete."]);
  await project.getByRole("tab", { name: "Activity" }).click();
  await expect(project.getByRole("tabpanel").locator(".plan-update p")).toHaveText(["Rollout complete.", "Smoke test passed. Review rollout."]);
  await project.getByRole("tab", { name: "Issues" }).press("Enter");
  await expect(project.locator(".issue-row")).toHaveCount(2);
  await button("Sub-issues of Rollout").click();
  await expect(project.locator(".issue-row")).toHaveCount(1);
  await issueLayout(page, "Board");
  await expect(project.locator('.issue-column[data-status="Done"]')).toContainText("Smoke test");
  await page.screenshot({ path: info.outputPath("project-board.png"), animations: "disabled" });
  await issueLayout(page, "List");
  await expect(button("Sub-issues of Rollout")).toHaveAttribute("aria-expanded", "false");
  await expect(project.locator(".issue-row")).toHaveCount(1);
});

for (const width of [1440, 390]) test(`project status options match their inline icons at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  const project = await openProject(page);
  const trigger = project.locator("#project-status");
  await trigger.click();
  const icons = page.getByRole("option").locator(".project-status-icon");
  await expect(icons).toHaveCount(5);
  await page.screenshot({ path: info.outputPath("status-options.png"), animations: "disabled" });
  for (const status of ["Planned", "In progress", "Paused", "Completed", "Canceled"]) {
    const option = page.getByRole("option", { name: status, exact: true });
    const icon = option.locator(".project-status-icon");
    await expect(icon).toBeVisible();
    await expect(icon).toHaveAttribute("data-status", status);
    const row = await option.boundingBox(), mark = await icon.boundingBox();
    expect(Math.abs(mark.y + mark.height / 2 - row.y - row.height / 2)).toBeLessThan(2);
    const color = await icon.evaluate(el => getComputedStyle(el).color);
    await option.click();
    await expect(trigger.locator(".project-status-icon")).toHaveAttribute("data-status", status);
    await expect(trigger.locator(".project-status-icon")).toHaveCSS("color", color);
    if (status !== "Canceled") await trigger.click();
  }
});

for (const width of [1440, 320]) test(`project header reflects overview edits without edit controls at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ colorScheme: width === 320 ? "light" : "dark" });
  const project = await openProject(page);
  await expect(project.getByRole("button", { name: /^(Close project|Project actions|Overview|Sessions)$/ })).toHaveCount(0);
  await expect(project.getByRole("region", { name: "Project sessions" })).toBeVisible();
  await expect(project.getByRole("heading", { name: "Sessions", exact: true })).toBeVisible();
  const header = project.locator(".project-header");
  await expect(header.locator(".icon-chevron, :scope > .icon-forward")).toHaveCount(0);
  await expect(header.getByText("Projects", { exact: true })).toHaveCount(0);
  await expect(header.getByRole("textbox")).toHaveCount(0);
  await expect(header.getByLabel("Change project icon and color")).toHaveCount(0);
  const heading = header.getByRole("heading", { name: "payments-api" });
  await expect(heading).toBeVisible();
  const headerIcon = header.locator(".project-emblem");
  const emblem = await headerIcon.boundingBox(), name = await heading.locator(".project-crumb > span:last-child").boundingBox();
  expect(name.x - emblem.x - emblem.width).toBeGreaterThanOrEqual(6);
  const crumb = header.getByRole("button", { name: "payments-api" });
  const base = page.url();
  await project.getByRole("tab", { name: "Activity" }).click();
  await expect(page).toHaveURL(`${base}/a`);
  const before = await crumb.boundingBox();
  await crumb.hover();
  await expect(crumb).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(crumb).toHaveCSS("border-width", "0px");
  await expect(crumb).toHaveCSS("box-shadow", "none");
  expect(await crumb.boundingBox()).toEqual(before);
  await expect(crumb).not.toHaveAttribute("aria-haspopup");
  await crumb.click();
  await expect(page).toHaveURL(base);
  await expect(project.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
  await project.getByRole("tab", { name: "Issues" }).click();
  await crumb.press("Enter");
  await expect(page).toHaveURL(base);
  await expect(page.locator("#project-preview")).toHaveCount(0);
  const bodyIcon = project.locator(".project-intro .project-emblem");
  const folder = page.locator(`#session-list [data-project="${cwd}"] .project-leading svg`);
  const gray = await folder.evaluate(el => getComputedStyle(el).color);
  await expect(folder).toHaveClass(/icon-cube/);
  await expect(headerIcon.locator(".icon-cube")).toHaveCSS("color", gray);
  await expect(bodyIcon.locator(".icon-cube")).toHaveCSS("color", gray);
  await expect(bodyIcon).toBeInViewport({ ratio: 1 });
  const bodyTitle = project.getByLabel("Project name");
  expect((await bodyTitle.boundingBox()).y).toBeGreaterThan((await bodyIcon.boundingBox()).y + (await bodyIcon.boundingBox()).height);
  const picker = page.getByRole("dialog", { name: "Project appearance" });
  const held = Promise.withResolvers();
  await page.route("**/api/project-colors", async route => { await held.promise; await route.continue(); }, { times: 1 });
  const saved = page.waitForResponse(response => response.url().endsWith("/api/project-colors") && response.request().postDataJSON().icon === "code");
  try {
    await bodyIcon.click();
    await expect(picker).toBeInViewport({ ratio: 1 });
    await expect(project.locator(".project-emblem[title]")).toHaveCount(0);
    await picker.getByRole("radio", { name: "Folder" }).hover();
    await expect(picker.locator("[title]")).toHaveCount(0);
    await expect(picker.getByRole("radio", { name: "Cube" })).toBeChecked();
    await expect(picker.locator(".icon-cube")).toHaveCSS("color", gray);
    const defaultSwatch = picker.locator('[data-folder-color="default"] .folder-color-dot');
    await expect(defaultSwatch).toHaveCSS("background-color", gray);
    await picker.screenshot({ path: info.outputPath("folder-hover.png"), animations: "disabled" });
    await picker.getByRole("radio", { name: "Purple" }).check();
    await expect(defaultSwatch).toHaveCSS("background-color", gray);
    const purple = await picker.locator('[data-folder-color="purple"] .folder-color-dot').evaluate(el => getComputedStyle(el).backgroundColor);
    await expect(headerIcon.locator(".icon-cube")).toHaveCSS("color", purple);
    await expect(picker.locator(".icon-code")).toHaveCSS("color", purple);
    await picker.getByRole("radio", { name: "Code" }).check();
    await expect(headerIcon.locator(".icon-code")).toBeVisible();
    await expect(project).toHaveAttribute("data-folder-color", "purple");
    await page.screenshot({ path: info.outputPath("project-appearance.png"), animations: "disabled" });
  } finally { held.resolve(); }
  expect((await saved).ok()).toBe(true);
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(page.locator("#toast")).toBeHidden();
  await page.reload();
  await expect(headerIcon.locator(".icon-code")).toBeVisible();
  await expect(project).toHaveAttribute("data-folder-color", "purple");
  if (width > 320) {
    await expect(bodyIcon.locator(".icon-code")).toBeVisible();
    await expect(page.locator(`#session-list [data-project="${cwd}"] .project-toggle .icon-code`)).toBeVisible();
    await expect(page.locator('#session-list [data-project="/workspace/docs"] .project-toggle .icon-code')).toHaveCount(0);
  }
  await bodyIcon.press("Enter");
  await expect(picker.getByRole("radio", { name: "Code" })).toBeChecked();
  await page.route("**/api/project-colors", route => route.fulfill({ status: 503, json: { code: "storage_unavailable" } }));
  await picker.getByRole("radio", { name: "Star" }).click();
  await expect(page.locator("#toast")).toContainText("not saved");
  await expect(picker.getByRole("radio", { name: "Code" })).toBeChecked();
  await expect(headerIcon.locator(".icon-code")).toBeVisible();
});

test("opening a cold project adopts the read started on press without navigating early", async ({ page }) => {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  const project = page.locator(`#session-list [data-project="${cwd}"] .project-open`);
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  const held = Promise.withResolvers();
  const reads = [];
  await page.route("**/api/project?*", async route => {
    reads.push(new URL(route.request().url()).searchParams.get("cwd"));
    await held.promise;
    await route.continue();
  });
  try {
    await project.hover();
    await page.mouse.down();
    await expect.poll(() => reads).toEqual([cwd]);
    await expect(page.locator("#project-page")).toHaveCount(0);
    await page.mouse.up();
    await expect(page.locator("#project-summary")).toBeDisabled();
  } finally { held.resolve(); }
  await expect(page.locator("#project-summary")).toBeEnabled();
  expect(reads).toEqual([cwd]);
});

test("leaving a project press cancels the read and a completed press needs no second read", async ({ page }) => {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  const project = page.locator(`#session-list [data-project="${cwd}"] .project-open`);
  await page.evaluate(() => {
    const fetch = window.fetch;
    window.projectReads = [];
    window.fetch = (url, options) => {
      if (String(url).startsWith("/api/project?")) {
        window.projectReads.push(options.signal);
        if (window.projectReads.length === 1) return new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
      }
      return fetch(url, options);
    };
  });
  await project.hover();
  await page.mouse.down();
  await page.mouse.move(1, 1);
  expect(await page.evaluate(() => window.projectReads[0].aborted)).toBe(true);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await project.hover();
  const response = page.waitForResponse("**/api/project?*");
  await page.mouse.down();
  await (await response).finished();
  await expect(page.locator("#project-page")).toHaveCount(0);
  await page.mouse.up();
  await expect(page.locator("#project-status")).toBeVisible();
  expect(await page.evaluate(() => window.projectReads.length)).toBe(2);
});

test("returning to a project shows its saved snapshot while refreshing without replacing a draft", async ({ page, request }) => {
  const project = await openProject(page);
  const summary = project.getByLabel("Project summary");
  await summary.fill("Saved summary");
  await summary.press("Enter");
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  await page.locator('#session-list [data-project="/workspace/docs"] .project-open').click();
  await expect(summary).toHaveValue("");
  await expect(project.locator("#project-status")).toBeVisible();
  const saved = await (await request.get(projectUrl, { headers })).json();
  expect((await request.put("/api/project", { headers, data: { ...saved, summary: "Newer summary", status: "Paused" } })).ok()).toBe(true);
  const held = Promise.withResolvers();
  await page.route("**/api/project?*", async route => { await held.promise; await route.continue(); });
  try {
    await page.locator(`#session-list [data-project="${cwd}"] .project-open`).click();
    await expect(summary).toHaveValue("Saved summary");
    await expect(project.locator("#project-status")).toHaveText("Planned");
    await summary.fill("Draft during refresh");
  } finally { held.resolve(); }
  await expect(project.locator("#project-status")).toHaveText("Paused");
  await expect(summary).toHaveValue("Draft during refresh");
  await expect(project.getByRole("alert")).toContainText("changed elsewhere");
  await summary.press("Escape");
  await expect(summary).toHaveValue("Newer summary");
});

test("external project changes during a held refresh share one follow-up read without shifting the issue list", async ({ page, request }) => {
  let data = await (await request.get(projectUrl, { headers })).json();
  const publish = async title => {
    data.plan = { nextIssue: 2, milestones: [], updates: [], resources: [], issues: [{
      id: 1, title, status: "Todo", priority: "None",
      description: "", labels: [], sessionIds: [], relations: [], activity: [],
    }] };
    const response = await request.put("/api/project", { headers, data });
    expect(response.ok()).toBe(true);
    data = await response.json();
  };
  await publish("Original");
  let changes = 0;
  page.on("websocket", socket => socket.on("framereceived", ({ payload }) => {
    if (JSON.parse(String(payload)).projects) changes++;
  }));
  const project = await openProject(page);
  await project.getByRole("tab", { name: "Issues" }).click();
  const title = project.locator(".issue-row .issue-name");
  await expect(title).toHaveText("Original");
  const layouts = await project.evaluateHandle(async root => {
    await document.fonts.ready;
    const samples = new Set();
    let frame;
    function sample() {
      const nodes = root.querySelectorAll(".project-view-bar, .issue-new, .issue-toolbar button, .issue-row");
      samples.add(JSON.stringify(Array.from(nodes, node => node.getBoundingClientRect())));
      frame = requestAnimationFrame(sample);
    }
    sample();
    return () => { cancelAnimationFrame(frame); return [...samples]; };
  });

  const held = Promise.withResolvers();
  let reads = 0, captured = false;
  await page.route("**/api/project?*", async route => {
    if (++reads !== 1) return route.continue();
    const response = await route.fetch();
    captured = true;
    await held.promise;
    await route.fulfill({ response });
  });
  try {
    await publish("First change");
    await expect.poll(() => captured).toBe(true);
    // Wait for distinct notifications so server-side coalescing cannot hide a burst of browser reads.
    for (const name of ["Second change", "Third change", "Newest"]) {
      const before = changes;
      await publish(name);
      await expect.poll(() => changes).toBeGreaterThan(before);
    }
    await expect(title).toHaveText("Original");
    expect(reads).toBe(1);
  } finally { held.resolve(); }
  await expect(title).toHaveText("Newest");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await layouts.evaluate(stop => stop())).toHaveLength(1);
  expect(reads).toBe(2);
});

test("signing out clears project snapshots before another login", async ({ page }) => {
  const project = await openProject(page);
  const summary = project.getByLabel("Project summary");
  await summary.fill("Previously saved");
  await summary.press("Enter");
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  const held = Promise.withResolvers();
  await page.route("**/api/project?*", async route => { await held.promise; await route.continue(); });
  try {
    await page.locator(`#session-list [data-project="${cwd}"] .project-open`).click();
    await expect(summary).toBeDisabled();
    await expect(summary).toHaveValue("");
  } finally { held.resolve(); }
  await expect(summary).toHaveValue("Previously saved");
});

for (const width of [1440, 320]) test(`project overview keeps its header stable and reveals variable sections together at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 850 });
  const initial = await (await request.get(projectUrl, { headers })).json();
  const data = { ...initial, summary: "Project notes", status: "In progress", progress: 42,
    description: "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.",
    plan: { nextIssue: 1, issues: [], milestones: [{ id: crypto.randomUUID(), title: "Release" }], updates: [], resources: [] },
    documents: [{ id: crypto.randomUUID(), title: "Release plan", markdown: "" }] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const held = Promise.withResolvers();
  await page.route("**/api/project?*", async route => { await held.promise; await route.continue(); });
  const project = await openProjectDirectory(page, cwd);
  const row = project.locator(".session-card").first();
  const summary = project.getByLabel("Project summary");
  await expect(summary).toBeDisabled();
  await expect(row).toBeHidden();
  await page.evaluate(() => document.fonts.ready);
  const before = await summary.boundingBox();
  const plus = await project.getByLabel("New issue", { exact: true }).boundingBox();
  await expect(project).not.toContainText("Loading project");
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "true");
  await page.screenshot({ path: info.outputPath("pending-project.png"), animations: "disabled" });
  held.resolve();
  await expect(summary).toHaveValue("Project notes");
  await expect(project.getByText("Release plan")).toBeVisible();
  await expect(row).toBeVisible();
  expect(await summary.boundingBox()).toEqual(before);
  expect(await project.getByLabel("New issue", { exact: true }).boundingBox()).toEqual(plus);
  await page.screenshot({ path: info.outputPath("loaded-project.png"), animations: "disabled" });
});

test("editing status while a summary is saving preserves stored progress and uses the confirmed revision", async ({ page, request }) => {
  const initial = await (await request.get(projectUrl, { headers })).json();
  expect((await request.put("/api/project", { headers, data: { ...initial, progress: 42 } })).ok()).toBe(true);
  const project = await openProject(page);
  const held = Promise.withResolvers(), writes = [];
  await page.route("**/api/project", async route => {
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) await held.promise;
    await route.continue();
  });
  const summary = project.getByLabel("Project summary");
  await expect(project.locator('input[type="range"], output')).toHaveCount(0);
  await expect(project).not.toContainText("42%");
  try {
    await summary.fill("In review");
    await changeStatus(page, "Completed");
    await expect(summary).toHaveValue("In review");
    await expect.poll(() => writes.length).toBe(1);
  } finally { held.resolve(); }
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  expect(writes).toHaveLength(2);
  expect(writes[1].revision).toBe(writes[0].revision + 1);
  expect(await (await request.get(projectUrl, { headers })).json()).toMatchObject({ summary: "In review", status: "Completed", progress: 42 });
});

test("status and milestone saves keep unrelated controls active and preserve queued edits", async ({ page, request }, info) => {
  const read = async () => (await request.get(projectUrl, { headers })).json();
  const plan = {
    nextIssue: 1, issues: [], updates: [], health: "At risk",
    resources: [{ title: "Notes", url: "https://example.org/notes" }],
    milestones: [{ id: crypto.randomUUID(), title: "Beta" }],
  };
  const response = await request.put("/api/project", { headers, data: { ...await read(), plan } });
  expect(response.ok()).toBe(true);
  const { revision } = await response.json();
  const project = await openProject(page);
  const held = Promise.withResolvers(), writes = [];
  await page.route("**/api/project", async route => {
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) await held.promise;
    await route.continue();
  });
  const link = project.getByLabel("Edit link Notes");
  const health = project.locator("#project-health");
  const disabled = project.locator(":is(#project-health, #project-target-date, .project-add-resource, .plan-add, .project-web-link button):disabled");
  try {
    await changeStatus(page, "In progress");
    await expect.poll(() => writes.length).toBe(1);
    await expect(disabled).toHaveCount(0);
    await project.getByLabel("Edit milestone Beta").click();
    const title = page.getByLabel("Milestone title");
    await title.fill("Release");
    await title.press("Enter");
    await page.getByLabel("Close Milestone").click();
    await expect(project.locator(".project-overview .plan-milestone")).toHaveAttribute("aria-busy", "true");
    await expect(disabled).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("pending-milestone.png"), animations: "disabled", fullPage: true });
    await health.click();
    await page.getByRole("option", { name: "On track" }).click();
    await expect(health).toHaveText("On track");
    await link.focus();
    expect(writes).toHaveLength(1);
  } finally { held.resolve(); }
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  await expect(link).toBeFocused();
  expect(writes.map(write => write.revision)).toEqual([revision, revision + 1, revision + 2]);
  expect(await read()).toMatchObject({ status: "In progress", plan: { health: "On track", milestones: [{ title: "Release" }] } });
});

test("a failed milestone save remains retryable after a queued health change rolls back", async ({ page, request }) => {
  const project = await openProject(page);
  const held = Promise.withResolvers();
  await page.route("**/api/project", async route => {
    await held.promise;
    await route.fulfill({ status: 503, json: { code: "storage_unavailable" } });
  }, { times: 1 });
  await project.getByLabel("New milestone").click();
  const title = page.getByLabel("Milestone title");
  try {
    await title.fill("Release");
    await title.press("Enter");
    await page.getByLabel("Close Milestone").click();
    await expect(project.locator(".project-overview .plan-milestone")).toHaveAttribute("aria-busy", "true");
    await project.locator("#project-health").click();
    await page.getByRole("option", { name: "At risk" }).click();
    await expect(project.locator("#project-health")).toHaveText("At risk");
  } finally { held.resolve(); }
  await expect(project.locator("#project-health")).toHaveText("Health");
  await expect(project.getByLabel("Edit milestone Release")).toBeVisible();
  await project.getByRole("button", { name: "Retry" }).click();
  await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).plan?.milestones[0]?.title).toBe("Release");
});

test("a rejected first edit cannot rebase queued changes onto another browser's revision", async ({ page, request }) => {
  const project = await openProject(page);
  const held = Promise.withResolvers(), writes = [];
  await page.route("**/api/project", async route => {
    writes.push(route.request().postDataJSON());
    await held.promise;
    await route.continue();
  });
  const summary = project.getByLabel("Project summary");
  try {
    await summary.fill("My draft");
    await changeStatus(page, "Completed");
    await expect.poll(() => writes.length).toBe(1);
    const data = { ...writes[0], summary: "Other browser", status: "Paused" };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  } finally { held.resolve(); }
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  await expect(project.getByRole("alert")).toContainText("changed elsewhere");
  await summary.press("Enter");
  await expect(summary).toHaveValue("My draft");
  await project.getByRole("button", { name: "Reload", exact: true }).click();
  await expect(summary).toHaveValue("Other browser");
  await expect(project.locator("#project-status")).toHaveText("Paused");
  expect(writes).toHaveLength(1);
});

test("project name and summary edit in place, commit on Enter or blur and cancel on Escape", async ({ page }) => {
  const project = await openProject(page);
  const title = project.getByLabel("Project name");
  const summary = project.getByLabel("Project summary");
  for (const field of [title, summary]) {
    await expect(field).toHaveAttribute("autocomplete", "off");
    await expect(field).toHaveCSS("border-width", "0px");
    await field.focus();
    await expect(field).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  }
  const before = await project.locator(".session-card").boundingBox();
  await title.fill("Payments");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await summary.fill("Keyboard update");
  await expect(project.locator("#project-heading")).toHaveText("Payments");
  await expect(page.locator(`#session-list [data-project="${cwd}"] .project-name`)).toHaveText("Payments");
  await summary.press("Enter");
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  await summary.fill("Discard");
  await summary.press("Escape");
  await expect(summary).toHaveValue("Keyboard update");
  await title.fill("Discard");
  await title.press("Escape");
  await expect(title).toHaveValue("Payments");
  for (const field of [title, summary]) {
    await field.hover();
    expect(await field.evaluate(el => !!el.closest("[title]"))).toBe(false);
  }
  expect(await project.locator(".session-card").boundingBox()).toEqual(before);
  await page.reload();
  await expect(title).toHaveValue("Payments");
  await expect(summary).toHaveValue("Keyboard update");
});

test("narrowing a Markdown document keeps vertical scrolling over code, tables and source", async ({ page, request }) => {
  const original = await (await request.get(projectUrl, { headers })).json();
  const markdown = `\`\`\`\n${"x".repeat(90)}\n\`\`\`\n\n|${" W |".repeat(24)}\n|${" --- |".repeat(24)}\n\n${"Paragraph.\n\n".repeat(100)}`;
  const data = { ...original, documents: [{ id: crypto.randomUUID(), title: "Guide", markdown }] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  const project = await openProject(page);
  await project.getByRole("button", { name: "Guide" }).click();
  const scroll = project.locator(".document-scroll");
  const before = (await scroll.boundingBox()).width;
  await page.setViewportSize({ width: 880, height: 700 });
  await expect.poll(async () => (await scroll.boundingBox()).width).toBeLessThan(before);
  for (const block of [project.locator(".project-markdown pre"), project.locator(".project-markdown table")]) {
    await block.hover();
    await page.mouse.wheel(100, 0);
    await expect.poll(() => block.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    await page.mouse.wheel(0, 200);
    await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await scroll.evaluate(el => { el.scrollTop = 0; });
  }
  await project.getByText("Paragraph.", { exact: true }).first().click();
  await project.getByLabel("Document Markdown").hover({ position: { x: 20, y: 40 } });
  await page.mouse.wheel(0, 200);
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
});

test("project properties and Markdown persist; previews are sanitized and deletion requires confirmation", async ({ page }, info) => {
  await page.route("**/sw.js", route => route.abort());
  const project = await openProject(page);
  await project.getByLabel("Project summary").fill("Improve payment reliability and simplify retries.");
  await changeStatus(page, "In progress");
  await newDocument(page);
  const doc = project.locator("#project-document");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("#session-panel")).not.toHaveJSProperty("inert", true);
  await doc.getByLabel("Document title").fill("Release notes");
  await doc.getByLabel("Document actions").click();
  await page.getByRole("menuitem", { name: "Edit Markdown source" }).click();
  await doc.getByLabel("Document Markdown").fill("# Milestones\n\n![external](https://example.invalid/image.png)\n\n<script>bad()</script>");
  await doc.getByLabel("Document Markdown").blur();
  await expect(doc.locator(".project-markdown h1")).toHaveText("Milestones");
  await expect(doc.locator(".project-markdown img, .project-markdown script")).toHaveCount(0);
  await expect(doc).toHaveAttribute("data-dirty", "false");
  await doc.getByLabel("Close document").click();
  await expect(project.getByText("Release notes")).toBeVisible();
  await page.reload();
  await expect(project.getByLabel("Project summary")).toHaveValue("Improve payment reliability and simplify retries.");
  await expect(project.locator("#project-status")).toContainText("In progress");
  await page.screenshot({ path: info.outputPath("project-overview.png"), animations: "disabled" });
  await expect(project.getByLabel("Project summary")).toBeVisible();
  await expect(project.locator(".session-card")).toHaveCount(1);
  await project.getByText("Release notes").click();
  await doc.getByText("Milestones", { exact: true }).click();
  await expect(doc.getByLabel("Document Markdown")).toBeFocused();
  await doc.getByLabel("Document title").fill("Updated notes");
  await doc.getByLabel("Document title").press("Control+s");
  await expect(doc).toHaveAttribute("data-dirty", "false");
  await page.keyboard.press("Escape");
  await expect(project.getByRole("button", { name: "Updated notes" })).toBeFocused();
  await project.getByText("Updated notes").click();
  await doc.getByLabel("Document actions").click();
  await page.getByRole("menuitem", { name: "Delete document" }).press("Enter");
  await page.route("**/api/project", route => route.fulfill({ status: 503, json: { code: "storage_unavailable" } }), { times: 1 });
  await doc.getByText("Delete", { exact: true }).click();
  await expect(doc.getByRole("alert")).toContainText("storage");
  await doc.getByRole("button", { name: "Retry delete" }).click();
  await expect(project.getByText("Updated notes")).toHaveCount(0);
  await expect(project.getByLabel("Add resource")).toBeVisible();
  await expect(project.locator("#project-status")).toHaveText("In progress");
  const add = await project.getByLabel("Add resource").boundingBox();
  const status = await project.locator("#project-status").boundingBox();
  expect(Math.abs(add.y + add.height / 2 - status.y - status.height / 2)).toBeLessThan(1);
});

test("concurrent changes preserve the local draft and reject stale or invalid writes", async ({ page, request }) => {
  const project = await openProject(page);
  await changeStatus(page, "In progress");
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  await project.getByLabel("Project summary").fill("Local draft");
  const original = await (await request.get(projectUrl, { headers })).json();
  const save = data => request.put("/api/project", { headers, data });
  expect((await save({ ...original, status: "Paused" })).status()).toBe(200);
  expect((await save(original)).status()).toBe(409);
  expect((await save({ ...original, progress: 101 })).status()).toBe(400);
  expect((await save({ ...original, cwd: "/unknown" })).status()).toBe(404);
  await expect(project.getByRole("alert")).toContainText("changed elsewhere");
  await expect(project.getByLabel("Project summary")).toHaveValue("Local draft");
  await project.getByLabel("Project summary").press("Enter");
  await expect(project.getByLabel("Project summary")).toHaveValue("Local draft");
  await project.getByLabel("Project summary").press("Escape");
  await expect(project.locator("#project-status")).toHaveText("Paused");
});

test("a slow status save permits writing a document and a failed document save keeps its draft", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  const project = await openProject(page);
  const { promise, resolve } = Promise.withResolvers();
  let writes = 0;
  await page.route("**/api/project", async route => {
    if (++writes === 1) await promise;
    else if (writes === 2) return route.fulfill({ status: 503, json: { code: "storage_unavailable" } });
    await route.continue();
  });
  await project.locator("#project-status").click();
  await page.getByRole("option", { name: "Paused" }).click();
  await newDocument(page);
  const dialog = page.locator("#project-document");
  await dialog.getByLabel("Document title").fill("Next steps");
  await dialog.getByLabel("Document body").fill("Waiting for review.");
  await expect(dialog).toHaveAttribute("aria-busy", "true");
  await expect(dialog.getByRole("status")).toHaveCount(0);
  resolve();
  await expect(dialog.getByRole("alert")).toContainText("storage");
  await expect(dialog.getByLabel("Document body")).toHaveText("Waiting for review.");
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(dialog).toHaveAttribute("data-dirty", "false");
  await dialog.getByLabel("Close document").click();
  await expect(project.getByText("Next steps")).toBeVisible();
  await page.reload();
  await expect(project.locator("#project-status")).toHaveText("Paused");
  await expect(project.getByText("Next steps")).toBeVisible();
});

test("a delayed document save does not overwrite later typing or close the editor", async ({ page, request }, info) => {
  await page.route("**/sw.js", route => route.abort());
  const project = await openProject(page);
  const held = Promise.withResolvers();
  const writes = [];
  await page.route("**/api/project", async route => {
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) await held.promise;
    await route.continue();
  });
  await newDocument(page);
  const doc = project.locator("#project-document");
  const body = doc.getByLabel("Document body");
  try {
    await doc.getByLabel("Document title").fill("测试");
    await body.fill("woc");
    await expect.poll(() => writes.length).toBe(1);
    await body.press("End");
    await body.press("Enter");
    await body.pressSequentially("## ");
    await page.keyboard.insertText("进度");
    await body.press("Enter");
    await body.pressSequentially("- Reviewed");
    await expect(body.locator("h2")).toHaveText("进度");
    await expect(body.locator("li")).toHaveText("Reviewed");
    await body.press("Control+s");
    await expect(body).toBeFocused();
    expect(writes).toHaveLength(1);
  } finally { held.resolve(); }
  await expect(doc).toHaveAttribute("data-dirty", "false");
  expect(writes.map(item => item.revision)).toEqual([0, 1]);
  const saved = await (await request.get(projectUrl, { headers })).json();
  expect(saved.documents[0].markdown).toBe("woc\n\n## 进度\n\n- Reviewed");
  await body.blur();
  await page.screenshot({ path: info.outputPath("document-workspace.png"), animations: "disabled" });
  await doc.getByText("Reviewed", { exact: true }).click();
  await expect(body).toBeFocused();
  await body.press("Control+a");
  await page.keyboard.insertText("Reading notes");
  await page.locator(`#session-list [data-project="${cwd}"] .project-open`).click();
  await project.getByRole("button", { name: "测试", exact: true }).click();
  await expect(doc.locator(".project-markdown")).toHaveText("Reading notes");
});

test("switching projects retains a failed draft only on its original project", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  const project = await openProject(page);
  await page.route("**/api/project", route => route.fulfill({ status: 503, json: { code: "storage_unavailable" } }), { times: 1 });
  await newDocument(page);
  const doc = project.locator("#project-document");
  await doc.getByLabel("Document title").fill("Unpublished");
  await doc.getByLabel("Document body").fill("Only for payments");
  await page.locator('#session-list [data-project="/workspace/docs"] .project-open').click();
  await expect(project.getByLabel("Project name")).toHaveValue("docs");
  await expect(doc).toBeHidden();
  await expect(page.getByText(/Document not saved/)).toBeVisible();
  await page.locator(`#session-list [data-project="${cwd}"] .project-open`).click();
  await expect(doc.getByLabel("Document title")).toHaveValue("Unpublished");
  await expect(doc.locator(".project-markdown")).toHaveText("Only for payments");
  await doc.getByRole("button", { name: "Retry" }).click();
  await expect(doc).toHaveAttribute("data-dirty", "false");
});

test("a remote revision cannot overwrite local edits or be overwritten by a stale save", async ({ page, request }) => {
  const project = await openProject(page);
  await newDocument(page);
  const doc = project.locator("#project-document");
  await doc.getByLabel("Document title").fill("Plan");
  const body = doc.getByLabel("Document body");
  await body.fill("Shared text");
  await body.press("Control+s");
  await expect(doc).toHaveAttribute("data-dirty", "false");
  const original = await (await request.get(projectUrl, { headers })).json();
  await doc.getByLabel("Document title").fill("");
  await body.fill("Private draft");
  original.documents[0].markdown = "Published elsewhere";
  expect((await request.put("/api/project", { headers, data: original })).ok()).toBe(true);
  await expect(doc.getByRole("alert")).toContainText("changed elsewhere");
  await expect(body).toHaveText("Private draft");
  await doc.getByLabel("Document title").fill("Plan");
  await body.press("Control+s");
  await expect(doc.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await doc.getByLabel("Close document").click();
  await doc.getByText("Discard", { exact: true }).click();
  await project.getByText("Plan", { exact: true }).click();
  await expect(body).toHaveText("Published elsewhere");
});

test("leaving for a session saves the document; Settings and sign out protect untitled changes", async ({ page, request }) => {
  const project = await openProject(page);
  const group = page.locator(`#session-list [data-project="${cwd}"]`);
  await group.locator(".project-toggle").click();
  await newDocument(page);
  await project.getByLabel("Document title").fill("Roadmap");
  const body = project.getByLabel("Document body");
  await body.fill("First release");
  await body.press("Control+a");
  await body.press("Control+b");
  await expect(body.locator("strong")).toHaveText("First release");
  await page.locator(`#session-list .session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).documents[0]?.markdown)
    .toBe("**First release**");
  await group.locator(".project-open").click();
  await project.getByText("Roadmap").click();
  await expect(body.locator("strong")).toHaveText("First release");
  await project.getByLabel("Document title").fill("");
  await page.locator("#workspace-menu-toggle").click();
  await expect(page.locator("#settings-page")).toBeVisible();
  await expect(project.locator("#project-document")).toHaveAttribute("data-dirty", "true");
  expect(await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true);
  const confirmation = page.waitForEvent("dialog");
  const signOut = page.locator("#disconnect").click();
  const dialog = await confirmation;
  expect(dialog.message()).toContain("discard unsaved edits");
  await dialog.dismiss();
  await signOut;
  await page.getByLabel("Close settings").click();
  await expect(project.getByLabel("Document title")).toHaveValue("");
  await expect(body.locator("strong")).toHaveText("First release");
  await project.getByLabel("Close document").click();
  await project.getByText("Discard", { exact: true }).click();
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  await expect(page.locator("#token")).toBeVisible();
});

test("return and Escape protect untitled edits and restore the document opener", async ({ page }) => {
  const project = await openProject(page);
  const open = project.getByLabel("Add resource");
  const dialog = page.locator("#project-document");
  await newDocument(page);
  await expect(dialog.getByLabel("Document title")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await newDocument(page);
  await dialog.getByLabel("Document body").fill("Unsaved");
  await dialog.getByLabel("Close document").click();
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await dialog.getByText("Cancel").click();
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("alert")).toContainText("Discard unsaved changes?");
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("alert")).toBeHidden();
  await expect(dialog.getByLabel("Document body")).toHaveText("Unsaved");
  await page.keyboard.press("Escape");
  await dialog.getByText("Discard", { exact: true }).click();
  await expect(open).toBeFocused();
  await newDocument(page);
  await expect(dialog.getByLabel("Document title")).toHaveValue("");
  await dialog.getByLabel("Close document").click();
  await expect(dialog).toBeHidden();
});

test.describe("Home Screen tablet", () => {
  test.use({ viewport: { width: 1180, height: 820 }, isMobile: true, hasTouch: true, colorScheme: "dark" });

  test("issue header keeps a solid status bar edge across rotation", async ({ page, request }, info) => {
    await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
    const data = await (await request.get(projectUrl, { headers })).json();
    const issue = { id: 1, title: "Project UI", status: "In progress", priority: "None", description: "",
      labels: [], sessionIds: [], relations: [], activity: [] };
    data.plan = { nextIssue: 2, milestones: [], issues: [issue], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    await project.getByRole("tab", { name: "Issues" }).tap();
    await project.getByLabel("Open issue Project UI").tap();
    await expect(project.locator("#project-issue-dialog-title")).toHaveText(issue.title);
    await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute("content", "default");
    for (const [width, height, inset] of [[1180, 820, 0], [820, 1180, 24]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(top => document.documentElement.style.setProperty("--canvas-top", `${top}px`), inset);
      await expect(page.locator("html")).toHaveAttribute("data-compact", String(width === 820));
      // The native blur isn't drawn by Playwright. Check the surface WebKit samples instead.
      const edge = await page.evaluate(() => {
        for (let el = document.elementFromPoint(innerWidth / 2, 4); el; el = el.parentElement) {
          const style = getComputedStyle(el);
          if (!["sticky", "fixed"].includes(style.position)) continue;
          const { x, y, width } = el.getBoundingClientRect();
          return { x, y, width, color: style.backgroundColor };
        }
      });
      const color = await page.locator("html").evaluate(el => getComputedStyle(el).backgroundColor);
      expect(edge).toEqual({ x: 0, y: 0, width, color });
      expect((await project.locator(".project-header").boundingBox()).y).toBe(inset);
      await page.screenshot({ path: info.outputPath(`tablet-issue-${width}.png`), animations: "disabled", fullPage: true });
      await project.getByRole("button", { name: "Issue actions" }).tap();
      await expect(page.getByRole("menuitem", { name: "Delete issue" })).toBeVisible();
      await page.keyboard.press("Escape");
    }
  });
});

for (const phone of [false, true]) test.describe(`project trail on ${phone ? "phone" : "desktop"}`, () => {
  test.use(phone ? { viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true }
    : { viewport: { width: 910, height: 720 } });

  test("long issue breadcrumbs scroll without moving header actions", async ({ page, request }, info) => {
    const data = await (await request.get(projectUrl, { headers })).json();
    const parent = { id: 1, title: "Prepare the next release for the mobile workspace", status: "Todo", priority: "None",
      description: "", labels: [], sessionIds: [], relations: [], activity: [] };
    const child = { ...parent, id: 2, title: "Verify the full title of a sub-issue on a small screen", parentId: 1 };
    data.plan = { nextIssue: 3, milestones: [], resources: [], updates: [], issues: [parent, child] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    const project = await openProject(page);
    const activate = locator => phone ? locator.tap() : locator.click();
    await activate(project.getByRole("tab", { name: "Issues" }));
    await activate(project.getByLabel(`Open issue ${parent.title}`));
    await activate(project.locator("#issue-detail").getByLabel(`Open issue ${child.title}`));
    const trail = project.locator(".project-trail");
    await expect(trail.locator("#project-issue-dialog-title")).toHaveText(child.title);
    await expect(trail).toHaveCSS("scrollbar-width", "none");
    expect(await trail.locator(".project-crumb > span:last-child").evaluateAll(labels =>
      labels.every(el => el.scrollWidth <= el.clientWidth))).toBe(true);
    const actions = project.getByRole("button", { name: "Issue actions" });
    const before = await actions.boundingBox();
    if (phone) {
      const box = await trail.boundingBox();
      const touch = await page.context().newCDPSession(page);
      const y = box.y + box.height / 2;
      for (let step = 0; step <= 8; step++) {
        await touch.send("Input.dispatchTouchEvent", { type: step ? "touchMove" : "touchStart",
          touchPoints: [{ x: box.x + box.width * (.9 - step * .1), y }] });
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await touch.detach();
    } else {
      await trail.hover();
      await page.mouse.wheel(0, 1000);
    }
    await expect.poll(() => trail.evaluate(el => el.scrollLeft)).toBeGreaterThan(80);
    await trail.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    await expect(trail.getByLabel("Copy issue ID", { exact: true })).toBeInViewport();
    expect(await actions.boundingBox()).toEqual(before);
    await page.screenshot({ path: info.outputPath("issue-trail.png"), animations: "disabled", fullPage: true });
    await activate(actions);
    await expect(page.getByRole("menuitem", { name: "Delete issue" })).toBeVisible();
  });
});

test.describe("project phone", () => {
  test.use({ viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true });

  test("issue title and breadcrumb align above paired phone properties", async ({ page, request }, info) => {
    await page.emulateMedia({ colorScheme: "dark" });
    const cwd = "/workspace/abr";
    const data = { id: PAYMENTS, patch: { cwd, title: "ABR 开发" } };
    expect((await request.post(`${CONTROL_URL}/session`, { headers, data })).ok()).toBe(true);
    const project = await (await request.get(`/api/project?${new URLSearchParams({ machineId: MACHINE, cwd })}`, { headers })).json();
    const milestone = { id: crypto.randomUUID(), title: "项目管理功能开发" };
    const issue = { id: 64, title: "issue centric 工作 flow 改进", description: "", status: "Todo", priority: "None",
      milestoneId: milestone.id, sessionIds: [PAYMENTS], activity: [], relations: [], labels: [] };
    project.plan = { nextIssue: 65, milestones: [milestone], issues: [issue, { ...issue, id: 63, title: "Other" }], updates: [], resources: [] };
    expect((await request.put("/api/project", { headers, data: project })).ok()).toBe(true);
    const panel = await openProjectDirectory(page, cwd);
    await panel.locator(".session-card").tap();
    const conversation = page.locator(".conversation-heading");
    await expect(conversation.locator(".project-crumb")).toHaveText("abr");
    await page.evaluate(() => document.fonts.ready);
    const positions = header => header.locator(".project-emblem, .project-crumb > span:last-child, .icon-forward")
      .evaluateAll(nodes => nodes.map(el => el.getBoundingClientRect().x));
    const session = await positions(conversation);
    await page.screenshot({ path: info.outputPath("phone-session.png"), animations: "disabled" });
    await conversation.locator(".project-crumb").tap();
    await expect(panel.locator("#project-heading")).toBeVisible();
    const header = panel.locator(".project-header");
    expect(await positions(header)).toEqual(session.slice(0, 2));
    await panel.getByRole("tab", { name: "Issues" }).tap();
    await panel.getByLabel(`Open issue ${issue.title}`).tap();
    await expect(panel.locator("#project-issue-dialog-title")).toHaveText(issue.title);
    expect((await positions(header)).slice(0, 3)).toEqual(session);
    const [name, key] = await panel.locator("#project-heading, #project-issue-dialog-title").evaluateAll(nodes =>
      nodes.map(node => {
        const { fontSize, lineHeight } = getComputedStyle(node);
        const { y, height } = node.getBoundingClientRect();
        return { fontSize, lineHeight, center: y + height / 2 };
      }));
    expect(name).toEqual(key);
    const title = panel.locator("#issue-title");
    expect(await title.evaluate(el => el.scrollHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)))).toBe(true);
    const agents = await panel.getByRole("heading", { name: "Agent", exact: true }).boundingBox();
    const pill = await panel.locator(".issue-session-pill").boundingBox();
    expect(pill.y).toBeGreaterThanOrEqual(agents.y + agents.height);
    expect(pill.y + pill.height).toBeLessThan((await panel.locator("#issue-status").boundingBox()).y);
    const pairs = [["#issue-status", "#issue-priority"], [".project-due", "#issue-parent"], [".issue-labels", "#issue-milestone"]];
    for (const [left, right] of pairs) {
      const a = await panel.locator(`.issue-properties ${left}`).boundingBox();
      const b = await panel.locator(`.issue-properties ${right}`).boundingBox();
      expect(a.y + a.height / 2).toBeCloseTo(b.y + b.height / 2, 0);
      expect(a.x).toBeLessThan(b.x);
    }
    await page.screenshot({ path: info.outputPath("phone-issue.png"), animations: "disabled" });
    await panel.locator(".issue-session-pill").tap();
    await expect(page.locator("#sessions-page")).toBeVisible();
  });

  test("milestone editor keeps both gutters with the phone keyboard open", async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: "dark" });
    const project = await openProject(page);
    await project.getByLabel("New milestone").tap();
    await page.setViewportSize({ width: 402, height: 320 });
    const dialog = page.locator("#project-milestone-dialog");
    const title = dialog.getByLabel("Milestone title");
    await expect(title).toBeFocused();
    await expect(project.locator(".milestone-list > #project-milestone-dialog")).toBeVisible();
    await expect(page.locator(".dialog-backdrop")).toBeHidden();
    const description = dialog.getByLabel("Milestone description");
    await expect(description).toBeInViewport();
    await page.screenshot({ path: info.outputPath("milestone-keyboard.png"), fullPage: true, animations: "disabled" });
    await description.tap();
    await description.fill("描述".repeat(40));
    await title.tap();
    await title.fill("Release ".repeat(18));
    await expect(title).toBeFocused();
    const box = await title.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(16);
    expect(box.x + box.width).toBeLessThanOrEqual(402 - 16);
    await dialog.getByLabel("Close Milestone").tap();
    expect(await project.evaluate(el => [document.documentElement, el, el.querySelector(".project-scroll")]
      .every(node => node.scrollWidth <= node.clientWidth && node.scrollLeft === 0))).toBe(true);
  });

  test("phone planning keeps long content inside the panel and confines horizontal scrolling to the board", async ({ page, request }, info) => {
    const project = await openProject(page);
    const tap = name => page.getByRole("button", { name, exact: true }).tap();
    const title = "移动端布局" + "X".repeat(120);
    await project.getByRole("tab", { name: "Issues" }).tap();
    await tap("New issue");
    const dialog = page.locator("#project-issue-dialog");
    await dialog.getByRole("button", { name: "Link session" }).tap();
    const sessions = dialog.getByRole("dialog", { name: "Link session" });
    await expect(sessions).toBeFocused();
    await sessions.getByRole("option", { name: "Payments API" }).tap();
    await expect(dialog.getByLabel("Link session")).toHaveText("Payments API");
    await dialog.getByLabel("Issue title").fill(title);
    const body = dialog.getByLabel("Issue description");
    await body.tap();
    await body.evaluate(el => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "Preview **this** ![remote](https://example.invalid/no.png)");
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    await expect(body.locator("strong")).toHaveText("this");
    await expect(body.locator("img[src]")).toHaveCount(0);
    const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
    await dialog.getByLabel("Choose issue images").setInputFiles({ name: "test.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await expect(body.locator("img[src]")).toBeVisible();
    const create = dialog.getByRole("button", { name: "Create issue" });
    await expect(create).toBeEnabled();
    await expect(create).toHaveCSS("height", "34px");
    await expect(dialog.locator("#issue-session")).toHaveCSS("height", "28px");
    await page.screenshot({ path: info.outputPath("phone-create.png"), animations: "disabled", fullPage: true });
    const button = await create.boundingBox();
    await page.touchscreen.tap(button.x + button.width / 2, button.y - 4);
    await expect(dialog.locator("#issue-detail #issue-title")).toHaveValue(title);
    await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
    await expect(page).toHaveURL(/\/i\/1$/);
    await page.reload();
    await expect(dialog.locator("#issue-detail #issue-title")).toHaveValue(title);
    await expectWorkspaceEditor(page);
    await expect(dialog.locator(".issue-description strong")).toHaveText("this");
    await expect(dialog.locator(".issue-description img[src]")).toHaveCount(1);
    await expect(body.locator("img[src]")).toHaveJSProperty("naturalWidth", 300);
    await tap("Remove image 1");
    await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).plan.issues[0].images ?? []).toEqual([]);
    await expect(dialog.locator(".issue-activity li span")).toHaveText(["Created issue"]);
    await expect(project.locator("#project-issue-dialog-title button")).toBeEnabled();
    await expect(dialog.getByLabel("Save issue")).toBeHidden();
    await expect(body.locator("img[src]")).toHaveCount(0);
    const fits = () => expect.poll(() => project.locator(".project-scroll").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await fits();
    await page.screenshot({ path: info.outputPath("phone-detail.png"), animations: "disabled" });
    await project.locator("#project-issue-dialog-title button").tap();
    await issueLayout(page, "Board");
    await page.setViewportSize({ width: 320, height: 740 });
    await fits();
    const board = project.locator(".issue-board");
    await expect(board).toHaveCSS("overscroll-behavior-x", "none");
    await board.evaluate(el => { el.scrollLeft = el.clientWidth; });
    await expect.poll(() => board.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    await page.screenshot({ path: info.outputPath("phone-board.png"), animations: "disabled" });
    await issueLayout(page, "List");
    await expect(project.locator(".issue-name")).toHaveText(title);
    await fits();
  });

  test("empty planned project shows its single session without horizontal scrolling", async ({ page, request }, info) => {
    const directory = "/home/dev/hangxing/abr";
    const data = { id: PAYMENTS, patch: { cwd: directory, title: "ABR 开发" } };
    expect((await request.post(`${CONTROL_URL}/session`, { headers, data })).ok()).toBe(true);
    for (const alias of [
      { target: { kind: "machine", machineId: MACHINE }, name: "lz" },
      { target: { kind: "project", machineId: MACHINE, cwd: directory }, name: "hx/abr" },
    ]) {
      expect((await request.put("/api/inventory-aliases", { headers, data: { ...alias, revision: 0 } })).ok()).toBe(true);
    }

    const project = await openProjectDirectory(page, directory);
    await expect(project.getByLabel("Project name")).toHaveValue("hx/abr");
    await expect(project.locator("#project-heading button")).toHaveAccessibleDescription(`lz · ${directory}`);
    await expect(project.getByRole("group", { name: "Project properties" })).not.toContainText(directory);
    const session = project.locator(".session-card");
    await expect(session).toHaveText("ABR 开发");
    await expect(project.getByLabel("Project summary")).toBeEditable();
    await expect(project.getByLabel("Add resource")).toBeVisible();
    await expect(project.getByRole("tablist", { name: "Project view" })).toBeVisible();
    await expect(project.locator(".project-intro .project-emblem")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await expect(project.locator(".project-updates")).toHaveCount(0);
    await expect(session).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("project-phone.png"), fullPage: true, animations: "disabled" });
    expect(await project.evaluate(el => {
      const scrollers = [...el.querySelectorAll("*")].filter(node => ["auto", "scroll"].includes(getComputedStyle(node).overflowX));
      return [document.documentElement, el, ...scrollers].every(node => node.scrollWidth <= node.clientWidth);
    })).toBe(true);
    await project.locator("#project-status").tap();
    await page.getByRole("option", { name: "In progress" }).tap();
    await expect(project.getByLabel("Add resource")).toBeEnabled();
    await session.tap();
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await openSidebar(page);
    await page.locator(`#session-list [data-project="${directory}"] .project-open`).tap();
    await expect(project.locator("#project-status")).toHaveText("In progress");
    await expect(project.getByRole("slider")).toHaveCount(0);
    await project.getByLabel("Project summary").tap();
    await expect(project.getByLabel("Project summary")).toBeFocused();
    await project.getByLabel("Project summary").fill("整理项目文档与开发计划");
    await project.getByLabel("Add resource").tap();
    await page.getByRole("menuitem", { name: "Document", exact: true }).tap();
    const dialog = page.locator("#project-document");
    await dialog.getByLabel("Document title").fill("项目计划");
    await dialog.getByLabel("Document title").press("Enter");
    const body = dialog.getByLabel("Document body");
    await expect(body).toBeFocused();
    await page.setViewportSize({ width: 402, height: 370 });
    await body.pressSequentially("## ");
    await page.keyboard.insertText("开发计划");
    await body.press("Enter");
    await body.pressSequentially("- ");
    await page.keyboard.insertText("整理文档");
    await body.press("Enter");
    await page.keyboard.insertText("进度同步");
    await expect(body.locator("li")).toHaveText(["整理文档", "进度同步"]);
    await expect(body).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("document-editor.png"), animations: "disabled" });
    await body.blur();
    await expect(dialog.locator(".project-markdown h2")).toHaveText("开发计划");
    await page.setViewportSize({ width: 402, height: 874 });
    await page.screenshot({ path: info.outputPath("document-preview.png"), animations: "disabled" });
    await dialog.getByLabel("Close document").tap();
    await expect(dialog).toBeHidden();
    await expect(project.getByLabel("Project summary")).toHaveValue("整理项目文档与开发计划");
    await expect(project.getByText("项目计划")).toBeVisible();
    await page.screenshot({ path: info.outputPath("project-populated.png"), animations: "disabled" });
    await project.getByLabel("Add resource").tap();
    await page.screenshot({ path: info.outputPath("resource-menu.png"), animations: "disabled" });
    await page.getByRole("menuitem", { name: "项目计划" }).tap();
    await body.locator("li").first().tap();
    await expect(body).toBeFocused();
    await expect(body.locator("h2")).toHaveText("开发计划");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async text => { window.copiedDocument = text; },
      } });
    });
    await dialog.getByLabel("Document actions").tap();
    await page.getByRole("menuitem", { name: "Copy as Markdown" }).tap();
    await expect(dialog.getByRole("status")).toHaveCount(0);
    await expect(page.locator("#toast")).toBeHidden();
    expect(await page.evaluate(() => window.copiedDocument)).toBe("# 项目计划\n\n## 开发计划\n\n- 整理文档\n- 进度同步");
    await dialog.getByLabel("Document actions").tap();
    await page.getByRole("menuitem", { name: "Delete document" }).tap();
    await dialog.getByText("Cancel").tap();
    await dialog.getByLabel("Close document").tap();
    await expect(dialog).toBeHidden();
    await expect(project.getByText("项目计划")).toBeVisible();
  });
});

test("mobile project sessions keep their actions and creation directory", async ({ page, request }, info) => {
  expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id: DOCS, patch: { cwd } } })).ok()).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  const project = await openProject(page);
  await expect(project.locator(".session-card")).toHaveCount(2);
  await expect(project.getByRole("heading", { name: "Sessions", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("mobile-project.png"), animations: "disabled" });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(project.locator("#project-status")).toBeInViewport({ ratio: 1 });
  expect(await project.locator(".project-scroll").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(project.getByLabel("Add resource")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("narrow-project-dark.png"), animations: "disabled" });
  await project.getByLabel("Project name").click();
  await expect(project.getByLabel("Project name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(project.getByLabel("Project summary")).toBeVisible();
  await expect(project.locator(".session-card")).toHaveCount(2);
  await project.getByLabel("New session in project").click();
  await expect(page.locator("#draft-project")).toHaveAccessibleDescription(cwd);
  await expect(page.locator("#message")).toBeEditable();
  await page.goBack();
  const session = project.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  await session.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Star", exact: true }).click();
  await expect(session).toHaveAttribute("data-starred", "true");
  expect(await project.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await session.click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
});

test("sidebar filtering does not limit project sessions or retarget a project reorder", async ({ page, request }) => {
  expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id: DOCS, patch: { cwd } } })).ok()).toBe(true);
  const project = await openProject(page);
  await page.locator("#session-search").fill("Documentation");
  await expect(page.locator("#session-list .session-card")).toHaveCount(1);
  const cards = project.locator(".session-card");
  await expect(cards).toHaveCount(2);
  const first = await cards.first().getAttribute("data-session-id");
  await cards.first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move session down" }).click();
  await expect(cards.last()).toHaveAttribute("data-session-id", first);
  await page.locator("#session-search").fill("");
  await page.locator('#session-list [data-project="/workspace/archive"] .project-open').click();
  await expect(project.locator(".project-crumb")).toHaveAccessibleDescription(/\/workspace\/archive$/);
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("Archive cleanup");
});
