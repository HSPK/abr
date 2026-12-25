import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, MACHINE, OTHER_MACHINE, expandSessionProjects } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await page.locator("#message").focus();
  await page.keyboard.press("Control+k");
  await expect(page.locator("#global-search-input")).toBeFocused();
}
async function seed(request) {
  await control(request, "reset", { manySessions: 16, projectGroups: 3 });
  await control(request, "session", { id: PAYMENTS, patch: { title: "ABR interface polish", historyUpdatedAt: "2026-03-01T22:17:00.000Z" } });
  const titles = ["Review native message delivery", "Training results and evaluation", "Refine the file browser",
    "Investigate delayed command receipts across reconnecting sessions"];
  for (const [index, title] of titles.entries()) await control(request, "session", {
    id: `${MACHINE}:extension:extra-${index}`, patch: { title, activity: index % 2 ? "idle" : "waiting" },
  });
}
async function seedIssues(request, machineId, cwd, issues) {
  const headers = { authorization: `Bearer ${TEST_TOKEN}` };
  const response = await request.get(`/api/project?${new URLSearchParams({ machineId, cwd })}`, { headers });
  await expect(response).toBeOK();
  const project = await response.json();
  project.plan = { nextIssue: issues.at(-1).id + 1, milestones: [], resources: [], updates: [],
    issues: issues.map(issue => ({ status: "Todo", priority: "None", description: "", labels: [],
      sessionIds: [], relations: [], activity: [], ...issue })) };
  await expect(await request.put("/api/project", { headers, data: project })).toBeOK();
}

for (const [name, viewport, colorScheme, hasTouch] of [
  ["desktop-light", { width: 1440, height: 900 }, "light", false],
  ["desktop-dark", { width: 1440, height: 900 }, "dark", false],
  ["mobile-light", { width: 390, height: 844 }, "light", true],
  ["narrow-dark", { width: 320, height: 640 }, "dark", true],
]) test.describe(name, () => {
  test.use({ viewport, colorScheme, hasTouch });
  test("search stays restrained, stable and usable across scopes", async ({ page, request }, info) => {
    await seed(request);
    await page.clock.setFixedTime(new Date("2026-03-02T00:00:00Z"));
    await login(page);
    await page.evaluate(() => document.fonts.ready);
    const dialog = page.locator("#global-search-dialog"), input = page.locator("#global-search-input");
    const results = page.locator(".global-search-result");
    await expect(results.first().locator(".global-search-result-title")).toHaveText("ABR interface polish");
    await expect(results.first()).toHaveText("ABR interface polish");
    await expect(results.first()).toHaveAttribute("title", /payments-api .*2026-03-02 06:17/);
    await dialog.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
    const dot = await results.first().locator(".session-indicator").boundingBox();
    const label = await results.first().locator(".global-search-result-title").boundingBox();
    expect(dot.y + dot.height / 2).toBeCloseTo(label.y + label.height / 2, 0);
    if (hasTouch) expect((await results.first().boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect(await results.first().evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(results.first().locator(":scope > :first-child")).toHaveAccessibleName("Working");
    await expect(results.first().locator(".session-indicator")).toHaveCSS("animation-name", "none");
    await expect(results.locator("svg")).toHaveCount(0);
    await expect(input).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(input).toHaveCSS("border-top-width", "0px");
    await expect(results.first().locator(".global-search-result-title")).toHaveCSS("font-weight", "450");
    await expect(dialog).toHaveCSS("border-radius", "8px");
    await expect(page.locator(".global-search-scopes .button").first()).toHaveCSS("text-decoration-line", "none");
    if (hasTouch) {
      await expect(input).toHaveCSS("font-size", "16px");
      expect(await results.first().locator(".global-search-result-title").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    const box = await dialog.boundingBox();
    expect(box.width).toBeLessThanOrEqual(600);
    expect(box.height).toBeLessThanOrEqual(448);
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.y).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 8);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("sessions.png"), animations: "disabled" });

    const title = results.first().locator(".global-search-result-title");
    const before = await title.boundingBox();
    await input.press("ArrowDown");
    await expect(results.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(title).toHaveCSS("font-weight", "450");
    expect(await title.boundingBox()).toEqual(before);
    await input.fill("no-matching-session");
    await expect(page.locator(".global-search-empty")).toContainText("No results");
    expect(await dialog.boundingBox()).toEqual(box);

    await page.getByRole("tab", { name: "Messages", exact: true }).click();
    await input.fill("");
    await expect(page.locator(".global-search-empty")).toContainText("Search this conversation");
    expect(await dialog.boundingBox()).toEqual(box);
    await page.screenshot({ path: info.outputPath("message-search.png"), animations: "disabled" });

    await expect(dialog.getByRole("tab")).toHaveText(["Sessions", "Messages", "Issues", "Machines", "Connections"]);
    await expect(dialog.getByRole("tab").last()).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole("tab", { name: "Commands" })).toHaveCount(0);
    await input.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#message")).toBeFocused();
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
});

for (const width of [1440, 320]) test.describe(`issue search at ${width}px`, () => {
  test.use({ viewport: { width, height: 800 }, isMobile: width < 820, hasTouch: width < 820 });
  test("global search follows the sidebar mode but not its filters and opens the exact project", async ({ page, request }, info) => {
    await control(request, "reset");
    await seedIssues(request, MACHINE, "/workspace/services/payments-api", [{ id: 1, title: "Review payments" }]);
    await seedIssues(request, OTHER_MACHINE, "/workspace/archive", [{ id: 1, title: "Review migration", status: "Done" }]);
    await login(page);
    const activate = locator => width < 820 ? locator.tap() : locator.click();
    const input = page.locator("#global-search-input"), rows = page.locator(".global-search-result");
    await expect(input).toHaveAccessibleName("Search sessions");
    await input.fill("review migration");
    await activate(page.locator("#global-search-tab-issues"));
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("ARCHIVE-1");
    await input.clear();
    await expect(rows).toHaveCount(2);
    for (const [title, status] of [["Review migration", "Done"], ["Review payments", "Todo"]]) {
      const row = rows.filter({ hasText: title });
      const icon = row.locator(":scope > .issue-symbol:first-child");
      await expect(icon).toBeVisible();
      await expect(icon).toHaveAttribute("data-status", status);
      await expect(row).toHaveAccessibleDescription(new RegExp(status));
    }
    await page.screenshot({ path: info.outputPath("issues.png"), fullPage: true, animations: "disabled" });
    await activate(rows.filter({ hasText: "Review migration" }).locator(".issue-symbol"));
    await expect(page.locator("#issue-detail #issue-title")).toHaveValue("Review migration");
    await page.keyboard.press("Control+k");
    await expect(input).toHaveAccessibleName("Search sessions");
    await input.press("Escape");
    await openSidebar(page);
    await activate(page.locator("#filter-toggle"));
    await activate(page.locator("#registry-options").getByRole("button", { name: "Issues", exact: true }));
    await activate(page.locator("#filter-toggle"));
    await page.locator("#session-search").fill("payments");
    await expect(page.locator("#sidebar-issues [data-issue-key]")).toHaveText(["Review payments"]);
    await activate(page.getByRole("button", { name: "Global search" }));
    await expect(input).toHaveAccessibleName("Search issues");
    await expect(input).toHaveValue("");
    await expect(rows).toHaveCount(2);
    await input.fill("payments-1");
    await input.press("Enter");
    await expect(page.locator("#issue-detail #issue-title")).toHaveValue("Review payments");
    await expect(page.locator("#session-search")).toHaveValue("payments");
    await page.keyboard.press("Meta+k");
    await expect(page.locator("#global-search-tab-issues")).toHaveAttribute("aria-selected", "true");
    await expect(rows).toHaveCount(2);
  });
});

test("issue search includes projects beyond the first sidebar page", async ({ page, request }) => {
  await control(request, "reset", { manySessions: 26, projectGroups: 26 });
  await seedIssues(request, MACHINE, "/workspace/project-25", [
    { id: 1, title: "Late project" }, { id: 10, title: "Similar key" },
  ]);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.getByRole("button", { name: "Global search" }).click();
  await page.locator("#global-search-tab-issues").click();
  const input = page.locator("#global-search-input");
  await input.fill("project-25");
  await expect(page.locator(".global-search-result")).toHaveCount(2);
  await input.fill("project2-1");
  await expect(page.locator(".global-search-result").first()).toContainText("Late project");
  await input.press("Enter");
  await expect(page.locator("#issue-detail #issue-title")).toHaveValue("Late project");
});

test("refining a session search keeps matching rows and opens the current keyboard target", async ({ page, request }) => {
  await seed(request);
  await login(page);
  const input = page.locator("#global-search-input");
  const first = page.locator(".global-search-result").first();
  const initial = await first.elementHandle();
  await input.press("ArrowDown");
  await input.fill("ABR interface");
  await expect(first).toHaveAttribute("aria-selected", "true");
  expect(await first.evaluate((row, before) => row === before, initial)).toBe(true);
  await input.fill("Training results");
  await expect(first).toHaveText("Training results and evaluation");
  await input.press("Enter");
  await expect(page.locator(".session-card[aria-pressed=true]")).toHaveAttribute("data-session-id", `${MACHINE}:extension:extra-1`);
});

test("global history refinements reuse result rows and share complete searches with the message index", async ({ page, request }) => {
  await seed(request);
  await login(page);
  const queries = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/user-window") && url.searchParams.has("q")) queries.push(url.searchParams.get("q"));
  });
  await page.locator("#global-search-tab-messages").click();
  const input = page.locator("#global-search-input"), first = page.locator(".global-search-result").first();
  await input.fill("retry");
  await expect(first).toContainText(/retry/i);
  const initial = await first.elementHandle();
  await input.fill("Retry");
  await expect(page.locator("#global-search-results")).toHaveAttribute("aria-busy", "false");
  await expect(first).toContainText(/retry/i);
  await input.fill("retr");
  await expect(page.locator("#global-search-results")).toHaveAttribute("aria-busy", "false");
  expect(await first.evaluate((row, original) => row === original, initial)).toBe(true);
  await input.press("y");
  await expect(first).toContainText(/retry/i);
  await input.press("Escape");
  await page.locator("#user-overview").press("ArrowRight");
  await page.locator("#user-index-search").fill("retry");
  await expect(page.locator(".message-marker").first()).toContainText(/retry/i);
  await expect(page.locator(".navigation-summary")).toContainText("result");
  expect(queries).toEqual(["retry", "retr"]);
});

test("Enter cannot open a previous message result while a new search is pending", async ({ page, request }) => {
  await seed(request);
  await login(page);
  await page.getByRole("tab", { name: "Messages", exact: true }).click();
  const input = page.locator("#global-search-input");
  await input.fill("retry");
  await expect(page.locator(".global-search-result").first()).toBeVisible();
  await input.fill("no-such-message");
  await input.press("Enter");
  await expect(page.locator(".global-search-empty")).toContainText("No results");
  await expect(input).toBeFocused();
});

test("message search coalesces typing and reads pasted or IME-committed text immediately", async ({ page, request }) => {
  await seed(request);
  await login(page);
  await page.locator("#global-search-tab-messages").click();
  const input = page.locator("#global-search-input");
  const reads = await input.evaluate(element => {
    const searches = [], fetch = window.fetch;
    window.fetch = (url, options) => {
      const target = new URL(url, location.href);
      if (target.pathname.endsWith("/user-window")) searches.push(target.searchParams.get("q"));
      return fetch(url, options);
    };
    function edit(value, data, inputType, isComposing = false) {
      element.value = value;
      element.dispatchEvent(new InputEvent("input", { bubbles: true, data, inputType, isComposing }));
    }
    edit("r", "r", "insertText");
    edit("re", "e", "insertText");
    edit("重", "重", "insertFromPaste");
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    edit("重shi", "shi", "insertCompositionText", true);
    edit("重试", "试", "insertCompositionText", true);
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "试" }));
    return searches;
  });
  expect(reads).toEqual(["重", "重试"]);
  await input.fill("retr");
  await input.press("y");
  await expect(page.locator(".global-search-result").first()).toContainText(/retry/i);
});

test("message search continues partial native scans and abandons the old generation", async ({ page, request }) => {
  await seed(request);
  await login(page);
  let reads = 0, release;
  await page.route("**/user-window?**", async route => {
    if (new URL(route.request().url()).searchParams.get("q") !== "retry") return route.continue();
    const read = ++reads;
    const response = await route.fetch();
    const data = await response.json();
    if (read === 1) return route.fulfill({ json: { ...data, entries: [], matched: 0, complete: false, scannedThrough: 1 } });
    if (read === 2) {
      await new Promise(resolve => { release = resolve; });
      data.entries[0].preview = "Obsolete result";
    }
    await route.fulfill({ json: data });
  });
  try {
    await page.locator("#global-search-tab-messages").click();
    await page.locator("#global-search-input").fill("retry");
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator("#global-search-results")).toHaveAttribute("aria-busy", "true");
    await expect(page.locator(".global-search-empty")).toBeHidden();
    await control(request, "session", { id: PAYMENTS, patch: { generation: "reconnected" } });
    await expect(page.locator(".global-search-result").first()).toContainText(/retry/i);
    release();
    await expect(page.locator("#global-search-results")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("#global-search-results")).not.toContainText("Obsolete result");
  } finally { release?.(); }
});

test("global search opens a machine and a Teams account without expanding their groups", async ({ page, request }) => {
  await seed(request);
  await login(page);
  const input = page.locator("#global-search-input");
  await page.locator("#global-search-tab-machines").click();
  await input.fill("review-node");
  await input.press("Enter");
  await expect(page.getByLabel("Machine summary", { exact: true })).toContainText("review-node");
  await page.keyboard.press("Control+k");
  await page.locator("#global-search-tab-connections").click();
  await input.fill("fixture-user");
  await page.getByRole("option", { name: "fixture-user@example.com" }).click();
  await expect(page.locator("#connection-detail-heading")).toHaveText("fixture-user@example.com");
  for (const group of ["machines", "connections"]) {
    await expect(page.locator(`#${group}-tab`)).toHaveAttribute("aria-expanded", "false");
  }
});

test("search result time zone applies immediately and survives reload", async ({ page, request }) => {
  await seed(request);
  await page.clock.setFixedTime(new Date("2026-03-02T20:00:00Z"));
  await login(page);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator("#search-time-zone").click();
  await page.getByRole("option", { name: "UTC+5:45", exact: true }).click();
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(page.locator("#search-time-zone")).toHaveText("UTC+5:45");
    await page.keyboard.press("Meta+k");
    const session = page.getByRole("option", { name: /ABR interface polish/ });
    await expect(session).toHaveAttribute("title", /2026-03-02 04:02$/);
    await page.keyboard.press("Escape");
  }
});

test("keyboard selection scrolls into view, tabs retain focus and composition does not open results", async ({ page, request }) => {
  await seed(request);
  await control(request, "session", { id: PAYMENTS, patch: { title: "ABR 界面优化" } });
  await login(page);
  const input = page.locator("#global-search-input"), results = page.locator(".global-search-result");
  const count = await results.count();
  await input.press("ArrowUp");
  await expect(input).toHaveAttribute("aria-activedescendant", `global-search-result-${count - 1}`);
  await expect(results.last()).toHaveAttribute("aria-selected", "true");
  await expect(results.last()).toBeInViewport();
  expect(await page.locator("#global-search-results").evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await expect(input).toBeFocused();
  await input.fill("e");
  await expect(results.first()).toBeInViewport({ ratio: 1 });
  await input.clear();
  await input.press("ArrowUp");
  await input.press("ArrowDown");
  await expect(results.first()).toBeInViewport();
  await input.press("Tab");
  await expect(page.getByRole("tab", { name: "Sessions", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Messages", exact: true })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(page.getByRole("tab", { name: "Sessions", exact: true })).toBeFocused();
  await input.fill("界面");
  await expect(results).toHaveCount(1);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(results.first().getByRole("img", { name: "Idle" })).toHaveAttribute("data-state", "idle");
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  await expect(page.locator("#global-search-dialog")).toBeVisible();
  await expect(input).toHaveValue("界面");
  await input.press("Escape");
  await expect(page.locator("#global-search-dialog")).toBeHidden();
  await expect(page.locator("#message")).toBeFocused();
});

test("the search shell fits a short mobile viewport and can be dismissed outside", async ({ page, request }) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await seed(request);
  await login(page);
  const dialog = page.locator("#global-search-dialog"), box = await dialog.boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(8);
  expect(box.y + box.height).toBeLessThanOrEqual(312);
  await expect(page.getByRole("button", { name: "Close search" })).toBeInViewport();
  await page.mouse.click(2, 2);
  await expect(dialog).toBeHidden();
  await expect(page.locator("#message")).toBeFocused();
});
